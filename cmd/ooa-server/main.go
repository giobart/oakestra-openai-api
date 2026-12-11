// Command ooa-server is the addon backend: the OpenAI-compatible gateway on
// the public listener, the admin API for the addon UI on a second listener,
// and the loop that drives deployments through Oakestra.
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/api"
	"github.com/robertjndw/oakestra-openai-api/internal/auth"
	"github.com/robertjndw/oakestra-openai-api/internal/catalog"
	"github.com/robertjndw/oakestra-openai-api/internal/config"
	"github.com/robertjndw/oakestra-openai-api/internal/deploy"
	"github.com/robertjndw/oakestra-openai-api/internal/gateway"
	"github.com/robertjndw/oakestra-openai-api/internal/httpx"
	"github.com/robertjndw/oakestra-openai-api/internal/modelcsi"
	"github.com/robertjndw/oakestra-openai-api/internal/modelpack"
	"github.com/robertjndw/oakestra-openai-api/internal/oakestra"
	"github.com/robertjndw/oakestra-openai-api/internal/scheduler"
	"github.com/robertjndw/oakestra-openai-api/internal/store"
)

// version is set at build time with -ldflags "-X main.version=...".
var version = "dev"

func main() {
	if err := run(); err != nil {
		slog.Error("ooa-server failed", "err", err)
		os.Exit(1)
	}
}

// oakestraClient picks the client for where the addon is installed: the
// local node's socket in a p2p network, the system manager everywhere else.
func oakestraClient(cfg config.Config, logger *slog.Logger) (oakestra.Client, error) {
	if cfg.P2P() {
		logger.Info("oakestra: p2p network, using the node API socket", "socket", cfg.APISocket)
		return oakestra.NewP2P(oakestra.P2POptionsFromConfig(cfg))
	}
	logger.Info("oakestra: using the system manager", "api", cfg.Oakestra.API)
	opts := oakestra.OptionsFromConfig(cfg)
	opts.Logger = logger
	return oakestra.New(opts)
}

// pullStatus returns the client for the CSI drivers' progress endpoint, or
// nil when OOA_MODEL_CSI_STATUS_PORT leaves polling off.
func pullStatus(cfg config.Config, logger *slog.Logger) (*modelcsi.Client, error) {
	if cfg.ModelCSIStatusPort == 0 {
		logger.Info("model pull progress: off (OOA_MODEL_CSI_STATUS_PORT is 0)")
		return nil, nil
	}
	logger.Info("model pull progress: polling the CSI driver on each node", "port", cfg.ModelCSIStatusPort,
		"token", cfg.ModelCSIStatusToken != "")
	return modelcsi.New(modelcsi.Options{Driver: cfg.ModelCSIDriver, Port: cfg.ModelCSIStatusPort, Token: cfg.ModelCSIStatusToken})
}

func run() error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	logger := httpx.NewLogger(cfg.LogLevel)
	slog.SetDefault(logger)
	logger.Info("starting ooa-server", "version", version, "listen", cfg.Listen,
		"admin_listen", cfg.AdminListen, "plane", cfg.Plane, "admin_auth", cfg.AdminAuth)
	for _, w := range cfg.Warnings() {
		logger.Warn(w)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	db, err := store.Open(ctx, cfg.DataDir)
	if err != nil {
		return err
	}
	defer func() { _ = db.Close() }()

	oak, err := oakestraClient(cfg, logger)
	if err != nil {
		return err
	}
	registry := modelpack.NewClient(nil)
	pulls, err := pullStatus(cfg, logger)
	if err != nil {
		return err
	}
	if pulls != nil {
		defer func() { _ = pulls.Close() }()
	}
	opts := deploy.Options{Config: cfg, DB: db, Oakestra: oak, Logger: logger, References: registry}
	// A nil *modelcsi.Client stored in the interface would not be nil.
	if pulls != nil {
		opts.Pulls = pulls
	}
	mgr, err := deploy.New(opts)
	if err != nil {
		return err
	}
	access := auth.NewAccess(db)
	keys := auth.NewKeys(db, access)
	usage := gateway.NewUsageStore(db, logger)

	gw := gateway.New(gateway.Options{
		Auth:         keyAuth{keys},
		Quota:        quotaSource{access},
		Used:         usage,
		MaxAttempts:  cfg.MaxAttempts,
		MaxBodyBytes: int64(cfg.MaxBodyBytes),
		DebugHeaders: cfg.DebugHeaders,
		Logger:       logger,
		KnownModel:   knownModel(ctx, mgr),
		Usage:        usage,
	})
	deps := scheduler.Deps{Complete: gw.Complete, Logger: logger}
	strategy, setting := api.LoadScheduler(ctx, db, cfg.Scheduler, deps, logger)
	gw.SetStrategy(strategy)
	logger.Info("scheduler strategy", "strategy", strategy.Name())

	mgr.OnChange(func(eps []deploy.Endpoint) { gw.SetEndpoints(toGateway(eps)) })
	gw.OnUpstreamFailure(mgr.ReportFailure)

	var in *auth.Introspector
	if cfg.AdminAuth == config.AdminAuthIntrospect {
		in = auth.NewIntrospector(cfg.AuthURL, nil)
	}
	var models api.ModelCatalog
	if cfg.CatalogRepo != "" {
		cat, err := catalog.New(catalog.Options{
			Repo: cfg.CatalogRepo, Ref: cfg.CatalogRef, Logger: logger,
			Enrich: func(ctx context.Context, ref string) (catalog.Facts, error) {
				return catalogFacts(ctx, registry, ref)
			},
		})
		if err != nil {
			return err
		}
		// Warm the cache so the first visit to the Models page does not
		// wait for GitHub and every model's registry.
		go func() { _, _ = cat.List(ctx) }()
		models = cat
	}
	admin := api.New(api.Options{
		DB: db, Deploy: mgr, Keys: keys, Access: access, Gateway: gw, Playground: gw.ServePlayground, Usage: usage,
		SchedulerDeps: deps, Scheduler: setting, Inspector: registry, Catalog: models,
		AuthMode: cfg.AdminAuth, Introspector: in,
		PublicURL: cfg.PublicURL, Version: version, Logger: logger,
	})

	go checkOakestra(ctx, mgr, logger)

	// The usage writer has its own context: it stops only once both
	// listeners are down, so the requests they finished while draining are
	// still written before the database closes.
	usageCtx, stopUsage := context.WithCancel(context.WithoutCancel(ctx))
	usageDone := make(chan struct{})
	go func() {
		usage.Run(usageCtx)
		close(usageDone)
	}()
	defer func() {
		stopUsage()
		<-usageDone
	}()

	// The loop and both listeners share one context: whichever stops first
	// (a signal, a listener that cannot bind) stops the others, and each
	// finishes its bounded shutdown before the database closes.
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	errs := make(chan error, 3)
	go func() {
		mgr.Run(ctx)
		errs <- nil
	}()
	go func() { errs <- httpx.Serve(ctx, cfg.Listen, publicHandler(gw, db, logger)) }()
	go func() { errs <- httpx.Serve(ctx, cfg.AdminListen, adminHandler(admin, logger)) }()

	var all []error
	for range 3 {
		if err := <-errs; err != nil {
			all = append(all, err)
		}
		cancel()
	}
	logger.Info("ooa-server stopped")
	return errors.Join(all...)
}

// publicHandler serves /v1 and the health probes. Nothing else is routed
// here, so the admin API cannot be reached on the public port.
func publicHandler(gw *gateway.Gateway, db *store.DB, logger *slog.Logger) http.Handler {
	mux := http.NewServeMux()
	mux.Handle("/v1/", gw.Handler())
	mux.Handle("GET /healthz", httpx.Healthz(version))
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		if err := db.PingContext(r.Context()); err != nil {
			httpx.WriteError(w, r, httpx.Unavailable("database unavailable").Wrap(err))
			return
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]string{"status": "ready"})
	})
	mux.HandleFunc("/", notFound)
	return httpx.Chain(mux, httpx.RequestIDs, httpx.Logging(logger), httpx.Recover)
}

func adminHandler(admin *api.API, logger *slog.Logger) http.Handler {
	mux := http.NewServeMux()
	mux.Handle(api.Prefix+"/", admin.Handler())
	mux.Handle("GET /healthz", httpx.Healthz(version))
	mux.HandleFunc("/", notFound)
	return httpx.Chain(mux, httpx.RequestIDs, httpx.Logging(logger), httpx.Recover)
}

func notFound(w http.ResponseWriter, r *http.Request) {
	httpx.WriteError(w, r, httpx.NotFound("no route %s %s", r.Method, r.URL.Path))
}

// knownModel lets the gateway tell an unknown model (404) from one with no
// ready deployment (503). The gateway asks only when nothing is routable
// for the name, so a primary-key lookup per such request is cheap enough
// and never stale.
func knownModel(ctx context.Context, mgr *deploy.Manager) func(string) bool {
	return func(name string) bool {
		ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		_, err := mgr.GetModelByName(ctx, name)
		return err == nil
	}
}

func toGateway(eps []deploy.Endpoint) []gateway.Endpoint {
	out := make([]gateway.Endpoint, len(eps))
	for i, e := range eps {
		out[i] = gateway.Endpoint{
			DeploymentID: e.DeploymentID,
			ModelName:    e.ModelName,
			Auto:         e.Auto,
			Labels:       e.Labels,
			Capabilities: e.Capabilities,
			Cluster:      e.Cluster,
			Node:         e.Node,
			BaseURL:      e.BaseURL,
			EngineKey:    e.EngineKey,

			MaxModelLen:    e.MaxModelLen,
			ModelCreatedAt: e.ModelCreatedAt,
			Features:       e.Features,
		}
	}
	return out
}

// keyAuth and quotaSource adapt auth to the gateway's interfaces, so the
// two packages need not know each other.
type keyAuth struct{ keys *auth.Keys }

func (k keyAuth) Authenticate(ctx context.Context, secret string) (gateway.Caller, bool) {
	o, ok := k.keys.Authenticate(ctx, secret)
	return gateway.Caller{KeyID: o.ID, Username: o.Owner, Admin: o.OwnerAdmin}, ok
}

type quotaSource struct{ access *auth.Access }

func (q quotaSource) Quota(ctx context.Context, username string, admin bool) (gateway.Quota, bool, error) {
	l, err := q.access.Limit(ctx, username, admin)
	if err != nil || l.Tokens == nil {
		return gateway.Quota{}, false, err
	}
	return gateway.Quota{Tokens: *l.Tokens, Window: l.Duration, WindowName: l.Window}, true, nil
}

// checkOakestra only logs: the server must come up without Oakestra, and
// the deployment loop keeps retrying on its own.
func checkOakestra(ctx context.Context, mgr *deploy.Manager, logger *slog.Logger) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	if err := mgr.CheckOakestra(ctx); err != nil {
		logger.Warn("Oakestra is not reachable yet; deployments wait until it is", "err", err)
		return
	}
	logger.Info("Oakestra reachable with the service account")
}

// catalogTimeout bounds the registry reads for one catalog entry.
const catalogTimeout = 30 * time.Second

// catalogFacts sizes a catalog entry the way the model dialog sizes a
// reference, so both suggest the same memory and engine arguments.
func catalogFacts(ctx context.Context, registry *modelpack.Client, ref string) (catalog.Facts, error) {
	ctx, cancel := context.WithTimeout(ctx, catalogTimeout)
	defer cancel()
	info, err := registry.Inspect(ctx, ref)
	if err != nil {
		return catalog.Facts{}, err
	}
	rec := deploy.Recommend(info)
	return catalog.Facts{
		Params: info.ParamSize, Precision: info.Precision,
		DownloadBytes: info.WeightsBytes, MaxContext: info.MaxContext,
		MemoryMB: rec.MemoryMB, VGPUs: rec.VGPUs, EngineArgs: rec.EngineArgs,
		Reasoning: info.Reasoning, ToolCalls: info.ToolCalls != "",
	}, nil
}
