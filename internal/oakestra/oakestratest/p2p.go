package oakestratest

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"

	"github.com/robertjndw/oakestra-openai-api/internal/httpx"
	"github.com/robertjndw/oakestra-openai-api/internal/oakestra"
)

// P2PNodeSpec describes one member of a fake p2p network.
type P2PNodeSpec struct {
	// ID is the node's UUID, which a direct constraint names.
	ID, Hostname, Address string
	// Inactive lists the node as unreachable.
	Inactive bool
	// CSIDrivers defaults to DefaultCSIDrivers when nil.
	CSIDrivers    []string
	VCPUs, VGPUs  int
	FreeMemoryMB  int
	MemoryPercent float64
	VRAMMB        float64
	Architecture  string
}

// P2PNode is an in-memory fake of the API a p2p node serves an addon on its
// Unix socket: the one-cluster listing with its members, and services that
// are placed when they are created. Serve it on a socket or with httptest.
//
// Like the real node, it answers errors as plain text, names a service by
// its full name, lists no application without services, and parks a service
// as PENDING with no instance when its pinned node is missing, unreachable
// or lacks a CSI driver.
type P2PNode struct {
	mu       sync.Mutex
	nodes    []P2PNodeSpec
	services map[string]*p2pFakeService
	order    []string
	requests map[string]int
}

type p2pFakeService struct {
	app, appNS string
	ms         oakestra.Microservice
	node       string
	status     string
	detail     string
}

// NewP2PNode returns a fake network with the given members.
func NewP2PNode(nodes ...P2PNodeSpec) *P2PNode {
	return &P2PNode{nodes: nodes, services: map[string]*p2pFakeService{}, requests: map[string]int{}}
}

// AddNode adds a member and places the parked services that were waiting
// for it, as the real network retries when a node joins.
func (n *P2PNode) AddNode(spec P2PNodeSpec) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.nodes = append(n.nodes, spec)
	for _, s := range n.services {
		if s.node == "" {
			n.placeLocked(s)
		}
	}
}

// SetStatus overrides the status and detail of a placed service's instance.
func (n *P2PNode) SetStatus(serviceID, status, detail string) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if s, ok := n.services[serviceID]; ok {
		s.status, s.detail = status, detail
	}
}

// ServiceIDs returns the ids of the services that exist, in creation order.
func (n *P2PNode) ServiceIDs() []string {
	n.mu.Lock()
	defer n.mu.Unlock()
	return slices.Clone(n.order)
}

// Microservice returns the SLA entry a service was created with.
func (n *P2PNode) Microservice(serviceID string) (oakestra.Microservice, bool) {
	n.mu.Lock()
	defer n.mu.Unlock()
	s, ok := n.services[serviceID]
	if !ok {
		return oakestra.Microservice{}, false
	}
	return s.ms, true
}

// Requests returns how often method and path were requested.
func (n *P2PNode) Requests(method, path string) int {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.requests[method+" "+path]
}

// ServeHTTP implements http.Handler.
func (n *P2PNode) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.requests[r.Method+" "+r.URL.Path]++
	path := strings.TrimSuffix(r.URL.Path, "/")
	switch {
	case r.Method == http.MethodGet && path == "/api/clusters":
		httpx.WriteJSON(w, http.StatusOK, []any{n.clusterLocked()})
	case r.Method == http.MethodGet && path == "/api/applications":
		httpx.WriteJSON(w, http.StatusOK, n.applicationsLocked())
	case r.Method == http.MethodPost && path == "/api/service":
		n.createLocked(w, r)
	case r.Method == http.MethodGet && strings.HasPrefix(path, "/api/services/"):
		appID := strings.TrimPrefix(path, "/api/services/")
		out := []any{}
		for _, id := range n.order {
			if s := n.services[id]; s.app+"."+s.appNS == appID {
				out = append(out, n.viewLocked(id, s))
			}
		}
		httpx.WriteJSON(w, http.StatusOK, out)
	case strings.HasPrefix(path, "/api/service/"):
		n.serviceLocked(w, r, strings.TrimPrefix(path, "/api/service/"))
	default:
		http.Error(w, "404 page not found", http.StatusNotFound)
	}
}

func (n *P2PNode) serviceLocked(w http.ResponseWriter, r *http.Request, rest string) {
	id, sub, _ := strings.Cut(rest, "/")
	s, ok := n.services[id]
	if !ok {
		http.Error(w, fmt.Sprintf("service %s not found", id), http.StatusNotFound)
		return
	}
	switch {
	case r.Method == http.MethodGet && sub == "":
		httpx.WriteJSON(w, http.StatusOK, n.viewLocked(id, s))
	case r.Method == http.MethodDelete && sub == "":
		delete(n.services, id)
		n.order = slices.DeleteFunc(n.order, func(o string) bool { return o == id })
		httpx.WriteJSON(w, http.StatusOK, map[string]string{"message": "service deleted"})
	case r.Method == http.MethodDelete && strings.HasPrefix(sub, "instance/"):
		s.node, s.status = "", oakestra.StatusPending
		httpx.WriteJSON(w, http.StatusOK, map[string]string{"status": "undeployed"})
	default:
		http.Error(w, "405 method not allowed", http.StatusMethodNotAllowed)
	}
}

func (n *P2PNode) createLocked(w http.ResponseWriter, r *http.Request) {
	var sla oakestra.SLA
	if err := json.NewDecoder(r.Body).Decode(&sla); err != nil {
		http.Error(w, "invalid SLA: "+err.Error(), http.StatusBadRequest)
		return
	}
	if len(sla.Applications) == 0 {
		http.Error(w, "SLA contains no applications", http.StatusBadRequest)
		return
	}
	type appView struct {
		ApplicationID        string   `json:"applicationID"`
		ApplicationName      string   `json:"application_name"`
		ApplicationNamespace string   `json:"application_namespace"`
		Microservices        []string `json:"microservices"`
	}
	out := []appView{}
	for _, app := range sla.Applications {
		view := appView{ApplicationID: app.ApplicationName + "." + app.ApplicationNamespace,
			ApplicationName: app.ApplicationName, ApplicationNamespace: app.ApplicationNamespace, Microservices: []string{}}
		for _, ms := range app.Microservices {
			for _, c := range ms.Constraints {
				if c.Type == oakestra.ConstraintDirect && c.Cluster != "" && c.Cluster != oakestra.P2PClusterName {
					http.Error(w, fmt.Sprintf("direct constraint names cluster %q, but a p2p network is the one cluster %q",
						c.Cluster, oakestra.P2PClusterName), http.StatusBadRequest)
					return
				}
			}
			id := oakestra.FullServiceName(app.ApplicationName, app.ApplicationNamespace, ms.MicroserviceName, ms.MicroserviceNamespace)
			s := &p2pFakeService{app: app.ApplicationName, appNS: app.ApplicationNamespace, ms: ms}
			n.placeLocked(s)
			if _, exists := n.services[id]; !exists {
				n.order = append(n.order, id)
			}
			n.services[id] = s
			view.Microservices = append(view.Microservices, id)
		}
		out = append(out, view)
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

// placeLocked puts s on its pinned node, or parks it with the reason.
func (n *P2PNode) placeLocked(s *p2pFakeService) {
	pinned := ""
	for _, c := range s.ms.Constraints {
		if c.Type == oakestra.ConstraintDirect {
			pinned = c.Node
		}
	}
	s.node, s.status = "", oakestra.StatusPending
	for _, node := range n.nodes {
		if pinned != "" && node.ID != pinned {
			continue
		}
		if node.Inactive {
			s.detail = fmt.Sprintf("UNSCHEDULABLE: no capable node in the network: %s: no bid; retried when capacity appears", node.ID)
			return
		}
		for _, v := range s.ms.Volumes {
			if !slices.Contains(p2pDrivers(node), v.CSIDriver) {
				s.detail = fmt.Sprintf("UNSCHEDULABLE: no capable node in the network: %s: missing CSI driver %q; retried when capacity appears", node.ID, v.CSIDriver)
				return
			}
		}
		s.node, s.status, s.detail = node.ID, oakestra.StatusRunning, ""
		return
	}
	s.detail = fmt.Sprintf("UNSCHEDULABLE: no capable node in the network: %s: the service is pinned to this node, which is not a member of the network; retried when capacity appears", pinned)
}

func p2pDrivers(node P2PNodeSpec) []string {
	if node.CSIDrivers == nil {
		return DefaultCSIDrivers
	}
	return node.CSIDrivers
}

func (n *P2PNode) clusterLocked() map[string]any {
	nodes := []map[string]any{}
	active := 0
	for _, node := range n.nodes {
		status := "active"
		if node.Inactive {
			status = "unreachable"
		} else {
			active++
		}
		nodes = append(nodes, map[string]any{
			"node_id": node.ID, "address": node.Address, "status": status,
			"hostname": node.Hostname, "architecture": node.Architecture,
			"virtualization": []string{"docker"}, "csi_drivers": p2pDrivers(node),
			"cpu_cores": node.VCPUs, "memory_percent": node.MemoryPercent, "free_memory_mb": node.FreeMemoryMB,
			"gpu_cores": node.VGPUs, "vram_mb": node.VRAMMB, "instances": []any{},
		})
	}
	return map[string]any{
		"_id": oakestra.P2PClusterName, "cluster_name": oakestra.P2PClusterName, "mode": "p2p",
		"active": true, "active_nodes": active, "virtualization": []string{"docker"},
		"csi_drivers": []string{}, "last_modified_timestamp": 1796133900, "nodes": nodes,
	}
}

func (n *P2PNode) applicationsLocked() []oakestra.ApplicationInfo {
	byID := map[string]*oakestra.ApplicationInfo{}
	ids := []string{}
	for _, id := range n.order {
		s := n.services[id]
		appID := s.app + "." + s.appNS
		if byID[appID] == nil {
			byID[appID] = &oakestra.ApplicationInfo{ApplicationID: appID, ApplicationName: s.app, ApplicationNamespace: s.appNS}
			ids = append(ids, appID)
		}
		byID[appID].Microservices = append(byID[appID].Microservices, id)
	}
	out := make([]oakestra.ApplicationInfo, 0, len(ids))
	for _, id := range ids {
		out = append(out, *byID[id])
	}
	return out
}

func (n *P2PNode) viewLocked(id string, s *p2pFakeService) map[string]any {
	view := map[string]any{
		"microserviceID": id, "microservice_name": s.ms.MicroserviceName, "microservice_namespace": s.ms.MicroserviceNamespace,
		"applicationID": s.app + "." + s.appNS, "application_name": s.app, "application_namespace": s.appNS,
		"status": s.status, "status_detail": s.detail, "RR_ip": "10.30.0.1", "instance_list": []any{},
		"created_by": "addon:openai-api", "sla": s.ms,
	}
	if s.node == "" {
		return view
	}
	hostPort, _ := firstPortMapping(s.ms.Port)
	address := ""
	for _, node := range n.nodes {
		if node.ID == s.node {
			address = node.Address
		}
	}
	instDetail := s.detail
	if s.status != oakestra.StatusRunning && s.detail != "" {
		view["status_detail"] = fmt.Sprintf("instance 0 on node %s: %s", s.node, s.detail)
	}
	view["instance_list"] = []any{map[string]any{
		"instance_number": 0, "status": s.status, "status_detail": instDetail,
		"publicip": address, "host_ip": address, "host_port": hostPort,
		"worker_id": s.node, "cluster_id": oakestra.P2PClusterName,
	}}
	return view
}
