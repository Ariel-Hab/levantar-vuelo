import Config

# Cluster por DNS (Docker y Kubernetes). Si CLUSTER_DNS_QUERY está definida,
# libcluster le pregunta al DNS por ese nombre de servicio y se conecta a cada
# IP que devuelva.
#
# DNSPoll arma los nombres de nodo como "<node_basename>@<ip>", así que cada
# nodo tiene que arrancar con --name levantar@<su IP> (lo hace docker/entrypoint.sh).
# El sitio de contingencia se llama "contingencia@<IP>" pero le pregunta al DNS
# por los nodos de la región principal: CLUSTER_NODE_BASENAME sigue siendo
# "levantar". Una vez conectado a uno, Erlang lo conecta con todos.
if query = System.get_env("CLUSTER_DNS_QUERY") do
  config :levantar_vuelo, :cluster_topologies,
    dns: [
      strategy: Cluster.Strategy.DNSPoll,
      config: [
        polling_interval: 2_000,
        query: query,
        node_basename: System.get_env("CLUSTER_NODE_BASENAME", "levantar")
      ]
    ]
end

if config_env() != :test do
  # Dónde guarda ra el log de los grupos Raft. ra agrega una carpeta por nodo
  # adentro. En Kubernetes es un volumen emptyDir (sobrevive a un reinicio del
  # contenedor, se borra con el pod; ver k8s/app/4-deployment.yaml).
  # Como charlist: ra abre archivos con :dets, que no acepta rutas binarias.
  config :ra, data_dir: String.to_charlist(System.get_env("RA_DATA_DIR", "tmp/ra"))

  # Endpoints del laboratorio (/debug). No piden autenticación y permiten
  # desfasar relojes: en producción vienen apagados salvo LAB_ENABLED=true.
  lab_default = if config_env() == :prod, do: "false", else: "true"
  config :levantar_vuelo, :lab_enabled, System.get_env("LAB_ENABLED", lab_default) == "true"

  # Reloj desfasado, para los experimentos (ver LevantarVuelo.Clock)
  config :levantar_vuelo, :clock_skew_ms, String.to_integer(System.get_env("CLOCK_SKEW_MS", "0"))

  # Capacidad simulada inicial de cada nodo (ver config/config.exs). Un nodo que
  # arranca con un cluster andando copia la de sus vecinos.
  if per_s = System.get_env("CAPACITY_PER_S") do
    config :levantar_vuelo, :capacity,
      Keyword.put(Application.get_env(:levantar_vuelo, :capacity, []), :per_s, String.to_integer(per_s))
  end

  # Freno del rebalanceo (ver config/config.exs). Con 0 se ve cómo era antes:
  # los nodos nuevos quedan vacíos.
  if per_round = System.get_env("REBALANCE_PER_ROUND") do
    config :levantar_vuelo, :rebalance_per_round, String.to_integer(per_round)
  end
end
