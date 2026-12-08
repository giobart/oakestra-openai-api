package deploy

import (
	"context"
	"fmt"
	"math"
	"slices"
	"sync"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/httpx"
	"github.com/robertjndw/oakestra-openai-api/internal/oakestra"
)

// nodeCacheTTL keeps the nodes page from hitting every cluster's
// abstractor on each refresh. It outlasts the UI's 15 second poll, or every
// poll would miss; placing a deployment refreshes the list anyway.
const nodeCacheTTL = 20 * time.Second

// Node is a worker node as the placement UI shows it.
type Node struct {
	Cluster      string `json:"cluster"`
	Name         string `json:"name"`
	IP           string `json:"ip"`
	Architecture string `json:"architecture"`
	Active       bool   `json:"active"`
	VCPUs        int    `json:"vcpus"`
	// MemoryMB is available, not total, memory.
	MemoryMB int `json:"memory_mb"`
	// MemoryTotalMB estimates total memory from available memory and the
	// used percentage; the node engine reports no total. It reads slightly
	// low, because "used" excludes buffers and cache that "available" also
	// leaves out, which errs toward a larger vLLM share (see CapUnifiedMemory).
	MemoryTotalMB int      `json:"memory_total_mb"`
	VGPUs         int      `json:"vgpus"`
	VRAMMB        int      `json:"vram_mb"`
	CSIDrivers    []string `json:"csi_drivers"`
	// ModelpackCSI is whether the node advertises the configured model CSI
	// driver, without which a deployment there can never be scheduled.
	ModelpackCSI bool `json:"modelpack_csi"`
}

// NodeList is every node of every cluster whose abstractor answered.
type NodeList struct {
	Nodes []Node `json:"nodes"`
	// Warnings name clusters whose nodes could not be listed. One broken
	// abstractor must not hide the nodes of the others.
	Warnings []string `json:"warnings"`
	// Drains are the model references nodes may still be downloading for
	// removed deployments. Unlike the nodes they are read on every call:
	// a drain must show up the moment its deployment is removed.
	Drains []Drain `json:"drains"`

	failedClusters []string
}

// Nodes returns the node list, cached for up to nodeCacheTTL.
func (m *Manager) Nodes(ctx context.Context) (NodeList, error) {
	return m.nodeList(ctx, false)
}

// RefreshNodes reads the node list from Oakestra, bypassing the cache.
func (m *Manager) RefreshNodes(ctx context.Context) (NodeList, error) {
	return m.nodeList(ctx, true)
}

func (m *Manager) nodeList(ctx context.Context, fresh bool) (NodeList, error) {
	m.nodesMu.Lock()
	defer m.nodesMu.Unlock()
	if fresh || m.nodesAt.IsZero() || m.now().Sub(m.nodesAt) > nodeCacheTTL {
		nl, err := m.fetchNodes(ctx)
		if err != nil {
			return NodeList{}, err
		}
		m.nodes, m.nodesAt = nl, m.now()
	}
	nl := m.nodes
	nl.Nodes = slices.Clone(nl.Nodes)
	nl.Warnings = slices.Clone(nl.Warnings)
	drains, err := m.drains(ctx)
	if err != nil {
		return NodeList{}, err
	}
	nl.Drains = drains
	return nl, nil
}

func (m *Manager) fetchNodes(ctx context.Context) (NodeList, error) {
	clusters, err := m.oak.ListClusters(ctx)
	if err != nil {
		return NodeList{}, httpx.Unavailable("cannot list Oakestra clusters: %v", err).Wrap(err)
	}
	type result struct {
		nodes []oakestra.NodeResource
		err   error
	}
	results := make([]result, len(clusters))
	var wg sync.WaitGroup
	for i, cl := range clusters {
		wg.Go(func() {
			nodes, err := m.oak.ListNodes(ctx, cl)
			results[i] = result{nodes, err}
		})
	}
	wg.Wait()

	nl := NodeList{Nodes: []Node{}, Warnings: []string{}}
	for i, cl := range clusters {
		name := cl.DisplayName()
		if err := results[i].err; err != nil {
			nl.Warnings = append(nl.Warnings, fmt.Sprintf("cluster %s: cannot list nodes: %v", name, err))
			nl.failedClusters = append(nl.failedClusters, name)
			continue
		}
		for _, n := range results[i].nodes {
			nl.Nodes = append(nl.Nodes, m.nodeView(name, n))
		}
	}
	return nl, nil
}

func (m *Manager) nodeView(cluster string, n oakestra.NodeResource) Node {
	drivers := make([]string, 0, len(n.CSIDrivers))
	for _, d := range n.CSIDrivers {
		drivers = append(drivers, d.Name)
	}
	return Node{
		Cluster:       cluster,
		Name:          n.Name(),
		IP:            n.IP,
		Architecture:  n.Architecture,
		Active:        n.Active,
		VCPUs:         n.VCPUs,
		MemoryMB:      n.MemoryMB,
		MemoryTotalMB: n.TotalMemoryMB(),
		VGPUs:         n.VGPUs,
		VRAMMB:        int(math.Round(n.VRAMMB)),
		CSIDrivers:    drivers,
		ModelpackCSI:  slices.Contains(drivers, m.cfg.ModelCSIDriver),
	}
}

// UnifiedMemory reports whether the node's GPUs share memory with the host:
// it has GPUs but reports no VRAM, which is what nvidia-smi's N/A memory
// fields on a GB10 turn into.
func (n Node) UnifiedMemory() bool { return n.VGPUs > 0 && n.VRAMMB == 0 }

// find looks a node up. When its cluster could not be listed the node may
// still exist, so that is an error and not a miss: treating an outage as a
// missing node would reject a valid placement.
func (nl NodeList) find(cluster, node string) (Node, bool, error) {
	for _, n := range nl.Nodes {
		if n.Cluster == cluster && n.Name == node {
			return n, true, nil
		}
	}
	if slices.Contains(nl.failedClusters, cluster) {
		return Node{}, false, fmt.Errorf("the nodes of cluster %q cannot be listed right now", cluster)
	}
	return Node{}, false, nil
}
