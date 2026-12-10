package oakestra

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/config"
)

// P2PClusterName is the name and id of the one cluster a p2p network
// presents itself as.
const P2PClusterName = "p2p"

// StatusPending is the status of a p2p service no node has room for yet.
// The network places it by itself once one does, so it is not a failure.
const StatusPending = "PENDING"

// p2pNodeActive is the status of a member that answered the listing node.
const p2pNodeActive = "active"

// P2POptions configures a P2PClient.
type P2POptions struct {
	// Socket is the Unix socket of the local node's API
	// (OAKESTRA_API_SOCKET).
	Socket string
	// HTTPClient defaults to a client that dials Socket. Tests pass one
	// that reaches a fake node over TCP, together with BaseURL.
	HTTPClient *http.Client
	// BaseURL defaults to a placeholder host: over a Unix socket only the
	// path matters.
	BaseURL string
	// Timeout bounds each request; DefaultTimeout when zero.
	Timeout time.Duration
}

// P2POptionsFromConfig maps the server configuration to client options.
func P2POptionsFromConfig(cfg config.Config) P2POptions {
	return P2POptions{Socket: cfg.APISocket}
}

// P2PClient is the Client implementation for an addon installed in a p2p
// network. It talks to the node the addon runs on, over the Unix socket
// that node mounts into the addon's containers. There is no login: the
// socket identifies the addon, and the node lets it manage only the
// services it created.
type P2PClient struct {
	opts P2POptions
	hc   *http.Client
}

var _ Client = (*P2PClient)(nil)

// NewP2P validates opts and returns a client. It does not contact the node.
func NewP2P(opts P2POptions) (*P2PClient, error) {
	if opts.HTTPClient == nil {
		if !strings.HasPrefix(opts.Socket, "/") {
			return nil, fmt.Errorf("oakestra: node API socket %q is not an absolute path", opts.Socket)
		}
		socket := opts.Socket
		opts.HTTPClient = &http.Client{Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{Timeout: 10 * time.Second}).DialContext(ctx, "unix", socket)
			},
			MaxIdleConnsPerHost: 8,
			IdleConnTimeout:     90 * time.Second,
		}}
	}
	if opts.BaseURL == "" {
		opts.BaseURL = "http://oakestra-node"
	}
	opts.BaseURL = strings.TrimRight(opts.BaseURL, "/")
	if opts.Timeout <= 0 {
		opts.Timeout = DefaultTimeout
	}
	return &P2PClient{opts: opts, hc: opts.HTTPClient}, nil
}

// p2pCluster is the network as GET /api/clusters returns it. The totals use
// other names than a root's cluster list, and only a p2p network has nodes.
type p2pCluster struct {
	ID             string      `json:"_id"`
	Name           string      `json:"cluster_name"`
	Active         bool        `json:"active"`
	ActiveNodes    int         `json:"active_nodes"`
	CPUCores       float64     `json:"total_cpu_cores"`
	CPUPercent     float64     `json:"cpu_percent"`
	FreeMemoryMB   float64     `json:"memory_in_mb"`
	MemoryPct      float64     `json:"memory_percent"`
	GPUCores       float64     `json:"total_gpu_cores"`
	Virtualization []string    `json:"virtualization"`
	CSIDrivers     []CSIDriver `json:"csi_drivers"`
	LastModified   Timestamp   `json:"last_modified_timestamp"`
	Nodes          []p2pNode   `json:"nodes"`
}

// p2pNode is one member of the network.
type p2pNode struct {
	NodeID         string      `json:"node_id"`
	Address        string      `json:"address"`
	Status         string      `json:"status"`
	Hostname       string      `json:"hostname"`
	Architecture   string      `json:"architecture"`
	Virtualization []string    `json:"virtualization"`
	CSIDrivers     []CSIDriver `json:"csi_drivers"`
	CPUCores       int         `json:"cpu_cores"`
	CPUPercent     float64     `json:"cpu_percent"`
	MemoryPercent  float64     `json:"memory_percent"`
	FreeMemoryMB   int         `json:"free_memory_mb"`
	GPUCores       int         `json:"gpu_cores"`
	GPUPercent     float64     `json:"gpu_percent"`
	VRAMMB         float64     `json:"vram_mb"`
}

func (c *P2PClient) clusters(ctx context.Context, op string) ([]p2pCluster, error) {
	var out []p2pCluster
	if err := c.send(ctx, op, http.MethodGet, "/api/clusters", nil, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ListClusters implements Client: the network is one cluster.
func (c *P2PClient) ListClusters(ctx context.Context) ([]Cluster, error) {
	clusters, err := c.clusters(ctx, "list clusters")
	if err != nil {
		return nil, err
	}
	out := make([]Cluster, 0, len(clusters))
	for _, cl := range clusters {
		out = append(out, Cluster{
			ID: cl.ID, Name: cl.Name, Active: cl.Active, ActiveNodes: cl.ActiveNodes,
			MemoryMB: cl.FreeMemoryMB, MemoryPercent: cl.MemoryPct,
			VCPUs: cl.CPUCores, VGPUs: cl.GPUCores, CPUPercent: cl.CPUPercent,
			Virtualization: cl.Virtualization, CSIDrivers: cl.CSIDrivers, LastModified: cl.LastModified,
		})
	}
	return out, nil
}

// ListNodes implements Client. The members come with the cluster itself, so
// there is no resource abstractor to ask. A node is named by its id: that
// is what a direct constraint matches in a p2p network, and host names need
// not be unique there.
func (c *P2PClient) ListNodes(ctx context.Context, cluster Cluster) ([]NodeResource, error) {
	clusters, err := c.clusters(ctx, "list nodes of "+cluster.DisplayName())
	if err != nil {
		return nil, err
	}
	out := []NodeResource{}
	for _, cl := range clusters {
		if cl.ID != cluster.ID {
			continue
		}
		for _, n := range cl.Nodes {
			out = append(out, NodeResource{
				ID: n.NodeID, CandidateName: n.NodeID, Host: n.Hostname, IP: n.Address,
				Architecture: n.Architecture, VCPUs: n.CPUCores, CPUPercent: n.CPUPercent,
				MemoryMB: n.FreeMemoryMB, MemoryPercent: n.MemoryPercent,
				VRAMMB: n.VRAMMB, VGPUs: n.GPUCores, GPUUsage: n.GPUPercent,
				Virtualization: n.Virtualization, CSIDrivers: n.CSIDrivers,
				Active: n.Status == p2pNodeActive, LastModified: cl.LastModified,
			})
		}
	}
	return out, nil
}

// p2pAppID is an application's id in a p2p network: its name and namespace.
// Both are alphanumeric, so the dot splits it back unambiguously.
func p2pAppID(name, namespace string) string { return name + "." + namespace }

func splitP2PAppID(appID string) (name, namespace string, ok bool) {
	name, namespace, ok = strings.Cut(appID, ".")
	return name, namespace, ok && ValidName(name) && ValidName(namespace)
}

// CreateApplication implements Client. A p2p application exists through its
// services and cannot be created empty, so nothing is sent: the id is
// derived, and the first CreateService brings the application into being.
// That also means there is never a conflict to report.
func (c *P2PClient) CreateApplication(_ context.Context, app Application) (ApplicationInfo, error) {
	if !ValidName(app.ApplicationName) || !ValidName(app.ApplicationNamespace) {
		return ApplicationInfo{}, &APIError{Op: "create application", Status: http.StatusBadRequest,
			Message: "application name and namespace must match ^[a-zA-Z0-9]{1,32}$"}
	}
	return ApplicationInfo{
		ApplicationID:        p2pAppID(app.ApplicationName, app.ApplicationNamespace),
		ApplicationName:      app.ApplicationName,
		ApplicationNamespace: app.ApplicationNamespace,
		ApplicationDesc:      app.ApplicationDesc,
		Microservices:        []string{},
	}, nil
}

// GetApplications implements Client. It lists every application of the
// network: a p2p network has no per-user view, and the node only lets the
// addon change its own services anyway.
func (c *P2PClient) GetApplications(ctx context.Context) ([]ApplicationInfo, error) {
	var apps []ApplicationInfo
	if err := c.send(ctx, "list applications", http.MethodGet, "/api/applications", nil, &apps); err != nil {
		return nil, err
	}
	return apps, nil
}

// CreateService implements Client. In a p2p network creating a service also
// places its first instance, and the service id is its full name.
func (c *P2PClient) CreateService(ctx context.Context, appID string, ms Microservice) (string, error) {
	name, namespace, ok := splitP2PAppID(appID)
	if !ok {
		return "", &APIError{Op: "create service", Status: http.StatusNotFound, Message: "application " + appID + " not found"}
	}
	sla := SLA{SLAVersion: SLAVersion, Applications: []Application{{
		ApplicationName:      name,
		ApplicationNamespace: namespace,
		ApplicationDesc:      "LLM engines of the openai-api addon",
		Microservices:        []Microservice{ms},
	}}}
	id := FullServiceName(name, namespace, ms.MicroserviceName, ms.MicroserviceNamespace)
	var apps []ApplicationInfo
	if err := c.send(ctx, "create service "+ms.MicroserviceName, http.MethodPost, "/api/service", sla, &apps); err != nil {
		return "", err
	}
	for _, a := range apps {
		if slices.Contains(a.Microservices, id) {
			return id, nil
		}
	}
	return "", fmt.Errorf("oakestra: create service %s: %s missing from the response", ms.MicroserviceName, id)
}

// p2pService is a service as a p2p node returns it. It has no document id,
// and names the application fields differently from the system manager.
type p2pService struct {
	Service
	ApplicationName      string `json:"application_name"`
	ApplicationNamespace string `json:"application_namespace"`
}

func (s p2pService) service() Service {
	out := s.Service
	out.ID = out.MicroserviceID
	out.AppName, out.AppNS = s.ApplicationName, s.ApplicationNamespace
	return out
}

// ListServices implements Client.
func (c *P2PClient) ListServices(ctx context.Context, appID string) ([]Service, error) {
	var raw []p2pService
	if err := c.send(ctx, "list services", http.MethodGet, "/api/services/"+url.PathEscape(appID), nil, &raw); err != nil {
		return nil, err
	}
	out := make([]Service, len(raw))
	for i, s := range raw {
		out[i] = s.service()
	}
	return out, nil
}

// GetService implements Client.
func (c *P2PClient) GetService(ctx context.Context, serviceID string) (Service, error) {
	var raw p2pService
	if err := c.send(ctx, "get service", http.MethodGet, c.servicePath(serviceID), nil, &raw); err != nil {
		return Service{}, err
	}
	if raw.MicroserviceID == "" {
		return Service{}, &APIError{Op: "get service", Status: http.StatusNotFound, Message: "service " + serviceID + " not found"}
	}
	return raw.service(), nil
}

// DeleteService implements Client. A missing service counts as deleted.
func (c *P2PClient) DeleteService(ctx context.Context, serviceID string) error {
	err := c.send(ctx, "delete service", http.MethodDelete, c.servicePath(serviceID), nil, nil)
	if errors.Is(err, ErrNotFound) {
		return nil
	}
	return err
}

// DeployInstance implements Client. CreateService placed the first instance
// already, and the network keeps trying by itself while no node has room
// (the service is then StatusPending), so asking the node again would add a
// second engine. The call only confirms that the service still exists.
func (c *P2PClient) DeployInstance(ctx context.Context, serviceID string) error {
	_, err := c.GetService(ctx, serviceID)
	return err
}

// UndeployInstance implements Client.
func (c *P2PClient) UndeployInstance(ctx context.Context, serviceID string, instance int) error {
	return c.send(ctx, "undeploy instance", http.MethodDelete, c.servicePath(serviceID)+"/instance/"+strconv.Itoa(instance), nil, nil)
}

func (c *P2PClient) servicePath(serviceID string) string {
	return "/api/service/" + url.PathEscape(serviceID)
}

func (c *P2PClient) send(ctx context.Context, op, method, path string, body, out any) error {
	return sendJSON(ctx, c.hc, c.opts.Timeout, op, method, c.opts.BaseURL+path, "", body, out)
}
