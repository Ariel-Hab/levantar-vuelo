import Config

# Contra qué entorno corre el laboratorio (ver Lab.Config):
#
#   LAB_INFRA=kind     (por defecto) el cluster de k8s/up.sh: kubectl + docker
#   LAB_INFRA=compose  docker compose up de checkpoint-raft: docker
#
# Las URLs y nombres tienen valores por defecto para cada uno; se pueden pisar
# con LAB_TARGET, LAB_DR_TARGET, LAB_PORT, KUBE_CONTEXT, COMPOSE_PROJECT y
# COMPOSE_DIR.
#
# LAB_RESUMEN: dónde está el resumen de estudio que enlazan los conceptos del
# dashboard (GET /resumen). Las rutas relativas son desde lab/, donde corre.
if config_env() != :test do
  infra = System.get_env("LAB_INFRA", "kind")

  {target, dr_target} =
    case infra do
      "compose" -> {"http://localhost:4000", "http://localhost:4002"}
      _ -> {"http://localhost:4180", "http://localhost:4181"}
    end

  config :lab,
    infra: infra,
    port: String.to_integer(System.get_env("LAB_PORT", "4280")),
    target: System.get_env("LAB_TARGET", target),
    dr_target: System.get_env("LAB_DR_TARGET", dr_target),
    kube_context: System.get_env("KUBE_CONTEXT", "kind-levantar-vuelo-raft"),
    compose_project: System.get_env("COMPOSE_PROJECT", "checkpoint-raft"),
    compose_dir: System.get_env("COMPOSE_DIR", ".."),
    compose_cookie: System.get_env("COMPOSE_COOKIE", "levantar_vuelo_dev"),
    resumen: Path.expand(System.get_env("LAB_RESUMEN", "../../../repaso-arquitecturas-concurrentes.html")),
    docs_dir: Path.expand("../docs")
end
