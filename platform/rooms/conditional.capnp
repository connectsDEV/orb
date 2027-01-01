using Workerd = import "/workerd/workerd.capnp";

# Local rehearsal only. Each process uses a fresh scratch directory and
# restores authority exclusively from the conditional object service.
const local :Workerd.Config = (
  services = [
    (name = "room", worker = (
      modules = [
        (name = "worker.mjs", esModule = embed "worker.mjs"),
        (name = "server.mjs", esModule = embed "server.mjs"),
        (name = "rules.mjs", esModule = embed "rules.mjs")
      ],
      compatibilityDate = "2026-12-23",
      compatibilityFlags = ["nodejs_compat"],
      bindings = [
        (name = "HOST", durableObjectNamespace = (className = "ConditionalHost")),
        (name = "CUT_URL", fromEnvironment = "BAGLE_CUT_URL"),
        (name = "OBJECT", fromEnvironment = "BAGLE_OBJECT"),
        (name = "PLAYER", fromEnvironment = "BAGLE_PLAYER"),
        (name = "CONTROL", fromEnvironment = "BAGLE_CONTROL"),
        (name = "EXPIRES", fromEnvironment = "BAGLE_EXPIRES"),
        (name = "STAMP", fromEnvironment = "BAGLE_STAMP")
      ],
      durableObjectNamespaces = [
        (className = "ConditionalHost", uniqueKey = "bagle-local-recovery", enableSql = true)
      ],
      durableObjectStorage = (localDisk = "scratch"),
      globalOutbound = "object"
    )),
    (name = "scratch", disk = (path = "scratch", writable = true)),
    (name = "object", network = (allow = ["127.0.0.1/32"]))
  ],
  sockets = [(name = "room", http = (), service = "room")]
);
