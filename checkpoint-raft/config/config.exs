import Config

# Sin topologías no se forma ningún cluster (tests y `mix run` en local).
# En Docker las define config/runtime.exs a partir de CLUSTER_DNS_QUERY.
config :levantar_vuelo, :cluster_topologies, []

# Grupos Raft de los vuelos (ver LevantarVuelo.Flights y Membership):
#   factor:  cuántos miembros que votan tiene cada vuelo en la región principal.
#            Un cambio se confirma cuando lo guardó la mayoría (2 de 3).
#   timeout: ms que se espera a que un comando se confirme.
config :levantar_vuelo, :replication, factor: 3, timeout: 2_000

# Rebalanceo (ver Membership): cuántos cambios hace cada nodo por vuelta (cada
# 2 s) para que las copias y los líderes sigan al hash, por ejemplo después de
# sumar nodos. Es un freno: escalar no copia todos los logs a la vez. 0 lo
# apaga. En Kubernetes sale de REBALANCE_PER_ROUND (config/runtime.exs).
config :levantar_vuelo, :rebalance_per_round, 5

# Capacidad simulada de cada nodo (ver LevantarVuelo.Capacidad):
#   per_s:       pedidos por segundo que atiende cada nodo. 0 = sin límite (apagada).
#                En Kubernetes sale de CAPACITY_PER_S; en caliente, POST /debug/capacity.
#   max_wait_ms: más espera que esto en la cola y el pedido se rechaza (503,
#                "saturated"). Bastante menos que el timeout de Raft (2 s).
#   window_ms:   la ventana con que se mide la utilización.
config :levantar_vuelo, :capacity, per_s: 0, max_wait_ms: 500, window_ms: 10_000

# Desfase del reloj de este nodo, para simular relojes mal sincronizados (ver
# LevantarVuelo.Clock). En Kubernetes sale de CLOCK_SKEW_MS (config/runtime.exs).
config :levantar_vuelo, :clock_skew_ms, 0

# Endpoints del laboratorio bajo /debug (estado del cluster, eventos en vivo,
# relojes; ver LevantarVuelo.Lab.Router). En producción se prenden con
# LAB_ENABLED=true (config/runtime.exs).
config :levantar_vuelo, :lab_enabled, true

# ra guarda el log de cada grupo en disco: primero en un log compartido por
# todos los grupos del nodo (WAL) y después en archivos por grupo. Por defecto
# el WAL rota a los 512 MB; con vuelos chicos alcanza con mucho menos.
config :ra, wal_max_size_bytes: 64 * 1024 * 1024

# ra cuenta en :debug cada paso de cada elección y de cada grupo que arranca.
# Con :info quedan los cambios de líder y los de miembros.
config :logger, level: :info

if config_env() == :test do
  config :logger, level: :warning

  # Los tests corren en un solo nodo: cada vuelo es un grupo de un miembro.
  config :levantar_vuelo, :replication, factor: 1, timeout: 2_000

  # Un directorio nuevo en cada corrida: si no, al arrancar se relevantarían los
  # vuelos de la corrida anterior (ver Membership). test_helper.exs borra los viejos.
  config :ra,
    data_dir:
      String.to_charlist(Path.join([System.tmp_dir!(), "levantar_vuelo_test", "#{System.os_time()}"]))
end
