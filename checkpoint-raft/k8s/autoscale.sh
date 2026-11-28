#!/bin/sh
# Autoescalado OPCIONAL de la región principal: un HPA que mueve la cantidad
# de pods entre 3 y 6 según la CPU (k8s/extras/hpa.yaml; docs/kubernetes.md, 5.6).
#
# Uso, desde la raíz del proyecto (en Windows, desde Git Bash), con el cluster
# levantado (sh k8s/up.sh):
#
#   sh k8s/autoscale.sh on       instala metrics-server (si falta) y aplica el HPA
#   sh k8s/autoscale.sh off      borra el HPA: quedan los pods que haya
#   sh k8s/autoscale.sh status   qué mide el HPA, qué decidió y la CPU de cada pod
#
# up.sh no lo prende: por defecto el escalado es a mano. Con el HPA prendido no
# uses kubectl scale ni vuelvas a correr up.sh (ver el comentario de hpa.yaml).
# El laboratorio tiene el mismo interruptor (autoscale_on, autoscale_off) y
# corre estos mismos comandos.
set -e

CONTEXT=kind-levantar-vuelo-raft
# metrics-server, de un release fijo: siempre la misma versión, aunque salga otra
METRICS_SERVER=https://github.com/kubernetes-sigs/metrics-server/releases/download/v0.7.2/components.yaml

paso() { printf '\n==> %s\n' "$1"; }
run() { echo "+ $*"; "$@"; }

kubectl config use-context "$CONTEXT" >/dev/null

case "$1" in
  on)
    paso "1/3 metrics-server: mide la CPU y la memoria de cada pod (kind no lo trae)"
    if kubectl get deployment metrics-server -n kube-system >/dev/null 2>&1; then
      echo "Ya está instalado"
    else
      run kubectl apply -f "$METRICS_SERVER"
      # metrics-server le pide las mediciones al kubelet de cada máquina por
      # HTTPS. En kind, los kubelets usan certificados autofirmados que no
      # pasan la verificación: este flag la saltea. En un cluster real, no.
      run kubectl patch deployment metrics-server -n kube-system --type=json \
        -p '[{"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--kubelet-insecure-tls"}]'
    fi
    run kubectl rollout status deployment/metrics-server -n kube-system --timeout=3m

    paso "2/3 El HPA (k8s/extras/hpa.yaml)"
    run kubectl apply -f k8s/extras/hpa.yaml

    paso "3/3 Listo"
    echo "La primera medición tarda ~1 min: hasta entonces, TARGETS dice <unknown>."
    echo "Para mirarlo en vivo:  kubectl get hpa -w"
    echo "Para apagarlo:         sh k8s/autoscale.sh off"
    ;;

  off)
    paso "Borrando el HPA"
    run kubectl delete hpa levantar-vuelo --ignore-not-found
    # No vuelve a 3 pods: bajar varios de golpe puede dejar vuelos sin mayoría.
    echo
    echo "Quedan $(kubectl get deployment levantar-vuelo -o jsonpath='{.spec.replicas}') pods principales y nadie los cambia solo."
    echo "Para volver a 3, bajá de a uno y esperá un poco entre cada paso:"
    echo "  kubectl scale deployment/levantar-vuelo --replicas=<uno menos>"
    echo
    echo "metrics-server queda instalado (kubectl top lo usa). Para sacarlo:"
    echo "  kubectl delete -f $METRICS_SERVER"
    ;;

  status)
    paso "El HPA: CPU medida/objetivo, mínimo, máximo y pods"
    kubectl get hpa levantar-vuelo 2>/dev/null || echo "Apagado: no hay HPA"
    paso "Por qué decidió lo que decidió (condiciones y eventos)"
    kubectl describe hpa levantar-vuelo 2>/dev/null | sed -n '/^Conditions:/,$p'
    paso "CPU de cada pod principal (metrics-server)"
    kubectl top pods -l app=levantar-vuelo 2>/dev/null || echo "Sin mediciones: ¿metrics-server instalado y listo?"
    ;;

  *)
    sed -n '2,15p' "$0"
    exit 1
    ;;
esac
