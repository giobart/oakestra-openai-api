package main

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"strings"
	"time"

	"github.com/container-storage-interface/spec/lib/go/csi"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"

	"github.com/robertjndw/oakestra-openai-api/internal/modelcsi"
	"github.com/robertjndw/oakestra-openai-api/internal/oakestra"
	"github.com/robertjndw/oakestra-openai-api/internal/oakestra/oakestratest"
)

// Fake model sizes: the bar has something to fill, and the first tenth of
// the stage reports no total, as the driver does before it has the manifest.
const (
	fakeModelBytes  = 6 << 30
	fakeModelLayers = 4
)

// csiStatus answers ListVolumes like the ModelPack CSI driver's external
// endpoint, for every simulated node at once (they share one address in
// compose). It reads the fake's instances: a volume of an instance in
// INSTANTIATION is PULLING with bytes growing over -stage-delay, one of a
// RUNNING instance is MOUNTED, and the rest are not listed, as the driver
// drops a failed pull.
type csiStatus struct {
	csi.UnimplementedControllerServer
	fake  *oakestratest.Fake
	stage time.Duration
	token string
	now   func() time.Time
}

func (s *csiStatus) ListVolumes(context.Context, *csi.ListVolumesRequest) (*csi.ListVolumesResponse, error) {
	resp := &csi.ListVolumesResponse{Entries: []*csi.ListVolumesResponse_Entry{}}
	for _, svc := range s.fake.Services() {
		inst := svc.LatestInstance()
		if inst == nil {
			continue
		}
		var state string
		var frac float64
		switch inst.Status {
		case oakestra.StatusInstantiation:
			state, frac = "PULLING", 0.99
			if s.stage > 0 {
				frac = min(float64(s.now().Sub(inst.LastModified.Time))/float64(s.stage), 0.99)
			}
		case oakestra.StatusRunning:
			state, frac = "MOUNTED", 1
		default:
			continue
		}
		for _, v := range svc.SLA.Volumes {
			if v.Config[v.CSIDriver+"/reference"] == "" {
				continue
			}
			resp.Entries = append(resp.Entries, volumeEntry(v, state, max(frac, 0)))
		}
	}
	return resp, nil
}

func volumeEntry(v oakestra.Volume, state string, frac float64) *csi.ListVolumesResponse_Entry {
	p := struct {
		Total           int   `json:"total"`
		Finished        int   `json:"finished"`
		TotalBytes      int64 `json:"total_bytes"`
		DownloadedBytes int64 `json:"downloaded_bytes"`
		Items           []any `json:"items"`
	}{Total: fakeModelLayers, Items: []any{}}
	if frac >= 0.1 {
		p.TotalBytes = fakeModelBytes
		p.DownloadedBytes = int64(frac * fakeModelBytes)
		p.Finished = int(frac * fakeModelLayers)
	}
	b, _ := json.Marshal(p)
	return &csi.ListVolumesResponse_Entry{Volume: &csi.Volume{VolumeId: v.VolumeID, VolumeContext: map[string]string{
		v.CSIDriver + "/reference":        v.Config[v.CSIDriver+"/reference"],
		modelcsi.StateKey(v.CSIDriver):    state,
		modelcsi.ProgressKey(v.CSIDriver): string(b),
	}}}
}

// auth mirrors the driver's interceptor: metadata must be present, and the
// first authorization value must match a configured token.
func (s *csiStatus) auth(ctx context.Context, req any, _ *grpc.UnaryServerInfo, h grpc.UnaryHandler) (any, error) {
	md, ok := metadata.FromIncomingContext(ctx)
	if !ok {
		return nil, status.Error(codes.Unauthenticated, "Missing metadata")
	}
	tokens := md["authorization"]
	if s.token != "" && (len(tokens) == 0 || strings.TrimSpace(tokens[0]) != s.token) {
		return nil, status.Error(codes.Unauthenticated, "Invalid token")
	}
	return h(ctx, req)
}

// serveCSIStatus serves s on lis until ctx ends.
func serveCSIStatus(ctx context.Context, lis net.Listener, s *csiStatus, logger *slog.Logger) error {
	srv := grpc.NewServer(grpc.UnaryInterceptor(s.auth))
	csi.RegisterControllerServer(srv, s)
	go func() {
		<-ctx.Done()
		srv.GracefulStop()
	}()
	logger.Info("fake CSI driver status endpoint listening", "listen", lis.Addr().String())
	if err := srv.Serve(lis); err != nil && !errors.Is(err, grpc.ErrServerStopped) {
		return err
	}
	return nil
}
