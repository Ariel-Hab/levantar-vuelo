#!/bin/sh
# Experimentos con el sitio de contingencia (ver docs/kubernetes.md, sección 6).
#
# Uso, desde la raíz del proyecto (en Windows, desde Git Bash):
#
#   sh k8s/contingencia.sh estado          pods de cada sitio y si el enlace está cortado
#   sh k8s/contingencia.sh cortar          corta el enlace entre la región principal y contingencia
#   sh k8s/contingencia.sh unir            lo vuelve a conectar
#   sh k8s/contingencia.sh reloj <ms> [pod]  desfasa el reloj de un pod (por defecto, el de contingencia)
#   sh k8s/contingencia.sh desastre        apaga la región principal y promueve contingencia
#   sh k8s/contingencia.sh promover        SOLO promueve contingencia, sin apagar la principal
#                                          (para ver el cerebro partido: no hacerlo en la vida real)
#   sh k8s/contingencia.sh volver          vuelve a levantar la región principal (failback)
#
# Cada paso usa kubectl, y "cortar"/"unir" además docker exec sobre la máquina
# de contingencia (un contenedor de kind). Los comandos se imprimen antes de
# correrlos, para que se puedan repetir a mano.
set -e

CONTEXT=kind-levantar-vuelo-raft
TAG=levantar-vuelo-corte

paso() { printf '\n==> %s\n' "$1"; }
run() { echo "+ $*"; "$@"; }

kubectl config use-context "$CONTEXT" >/dev/null

# La máquina (nodo de kind) del sitio de contingencia
dr_machine() { kubectl get nodes -l sitio=contingencia -o jsonpath='{.items[0].metadata.name}'; }

# Los rangos de IP de los pods de la región principal: kind le da uno a cada máquina
main_pod_cidrs() { kubectl get nodes -l sitio=principal -o jsonpath='{.items[*].spec.podCIDR}'; }

dr_pod() { kubectl get pod -l app=levantar-vuelo-contingencia -o jsonpath='{.items[0].metadata.name}'; }

# Corre una expresión de Elixir en el nodo de Erlang de un pod. Arranca otro
# nodo de Erlang dentro del pod (--hidden: no se suma al cluster), se conecta
# con la cookie y le pide al nodo de la app que la evalúe.
rpc() {
  pod=$1
  code=$2
  ip=$(kubectl get pod "$pod" -o jsonpath='{.status.podIP}')
  base=$(kubectl get pod "$pod" -o jsonpath='{.spec.containers[0].env[?(@.name=="NODE_BASENAME")].value}')
  base=${base:-levantar}
  cookie=$(kubectl get secret levantar-vuelo-cookie -o jsonpath='{.data.cookie}' | base64 -d)
  echo "+ ($base@$ip) $code"
  kubectl exec "$pod" -- elixir --hidden --name "sonda$$@$ip" --cookie "$cookie" \
    -e "IO.inspect(:erpc.call(:\"$base@$ip\", fn -> $code end))"
}

case "$1" in
  estado)
    paso "Pods (app=levantar-vuelo: región principal; app=levantar-vuelo-contingencia: contingencia)"
    run kubectl get pods -o wide -L app
    paso "Enlace con contingencia"
    if docker exec "$(dr_machine)" iptables -S FORWARD | grep -q "$TAG"; then
      echo "CORTADO (sh k8s/contingencia.sh unir para reconectar)"
    else
      echo "conectado"
    fi
    ;;

  cortar)
    # En kind, un pod le habla a otro de otra máquina con su propia IP (no la
    # de la máquina). Todo lo que entra y sale del pod de contingencia pasa por
    # la cadena FORWARD de su máquina: ahí se descarta lo que viene de, o va a,
    # los pods de la región principal. Los clientes (localhost:4181) siguen
    # llegando, como si los usuarios de ese país no notaran el corte.
    #
    # Erlang tarda hasta ~1 minuto en dar al otro lado por caído (net_ticktime).
    # Mientras tanto la conexión existe pero no pasa nada por ella.
    machine=$(dr_machine)
    paso "Cortando el enlace en la máquina $machine"
    for cidr in $(main_pod_cidrs); do
      run docker exec "$machine" iptables -I FORWARD -s "$cidr" -m comment --comment "$TAG" -j DROP
      run docker exec "$machine" iptables -I FORWARD -d "$cidr" -m comment --comment "$TAG" -j DROP
    done
    ;;

  unir)
    machine=$(dr_machine)
    paso "Reconectando el enlace en la máquina $machine"
    # Borra las reglas que agregó "cortar" (las reconoce por el comentario)
    run docker exec "$machine" sh -c \
      "iptables -S FORWARD | grep $TAG | sed 's/^-A /-D /' | while read -r rule; do iptables \$rule; done"
    ;;

  reloj)
    ms=${2:?uso: sh k8s/contingencia.sh reloj <ms> [pod]}
    pod=${3:-$(dr_pod)}
    paso "Desfasando el reloj de $pod en $ms ms"
    rpc "$pod" "LevantarVuelo.Clock.set_skew_ms($ms)"
    ;;

  promover)
    paso "Promoviendo contingencia (cada vuelo queda con un solo miembro que vota: este)"
    rpc "$(dr_pod)" "LevantarVuelo.Contingencia.promote()"
    ;;

  desastre)
    # Primero se apaga la región principal y DESPUÉS se promueve contingencia.
    # Al revés, si la región principal estuviera viva (aislada, no caída),
    # quedarían dos líderes vendiendo el mismo vuelo.
    paso "1/2 Apagando la región principal (se borran sus pods y sus logs)"
    run kubectl scale deployment/levantar-vuelo --replicas=0
    run kubectl wait --for=delete pod -l app=levantar-vuelo --timeout=120s
    paso "2/2 Promoviendo contingencia"
    rpc "$(dr_pod)" "LevantarVuelo.Contingencia.promote()"
    echo
    echo "Contingencia atiende en localhost:4181"
    ;;

  volver)
    # Los pods nuevos tienen otras IPs y el disco vacío. Membership, en
    # contingencia (que ahora es líder), los suma como miembros, les copia el
    # log y, cuando los 3 votan, contingencia deja de votar y vuelve a ser copia.
    paso "Levantando la región principal"
    run kubectl scale deployment/levantar-vuelo --replicas=3
    run kubectl rollout status deployment/levantar-vuelo --timeout=5m
    echo
    echo "En unos segundos los vuelos vuelven a tener líder en la región principal:"
    echo "  curl localhost:4180/flights/<id>/location"
    ;;

  *)
    sed -n '2,15p' "$0"
    exit 1
    ;;
esac
