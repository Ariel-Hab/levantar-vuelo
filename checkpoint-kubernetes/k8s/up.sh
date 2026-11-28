#!/bin/sh
# Levanta levantar-vuelo en un cluster local de kind. Se puede volver a correr
# después de cambiar el código: reconstruye la imagen y reemplaza los pods.
#
# Uso, desde la raíz del proyecto (en Windows, desde Git Bash):
#
#   sh k8s/up.sh
#
# Si tu red necesita los extra_hosts de docker-compose.override.yml para bajar
# las dependencias, pasáselos a docker build:
#
#   BUILD_FLAGS="--add-host repo.hex.pm:151.101.193.91 --add-host builds.hex.pm:151.101.193.91" sh k8s/up.sh
#
# Cada paso se puede correr a mano: son los comandos que aparecen abajo.
set -e

CLUSTER=levantar-vuelo
IMAGE=levantar-vuelo:dev

paso() { printf '\n==> %s\n' "$1"; }

command -v kind >/dev/null || { echo "Falta kind: winget install Kubernetes.kind (y abrí otra terminal)"; exit 1; }

paso "1/5 Cluster (kind create cluster), si no existe"
if kind get clusters 2>/dev/null | grep -qx "$CLUSTER"; then
  echo "Ya existe el cluster $CLUSTER"
else
  kind create cluster --config k8s/kind.yaml
fi
# kubectl puede hablar con varios clusters: cada uno es un "contexto". kind
# crea el contexto kind-<nombre>; nos aseguramos de que kubectl use ese.
kubectl config use-context "kind-$CLUSTER"

paso "2/5 Imagen (docker build)"
docker build ${BUILD_FLAGS:-} -t "$IMAGE" .

paso "3/5 Copiar la imagen a los nodos (kind load)"
# Los nodos de kind son contenedores con su propio runtime: no ven las imágenes
# de tu Docker. Hay que copiárselas a cada uno.
kind load docker-image "$IMAGE" --name "$CLUSTER"

paso "4/5 Aplicar los manifiestos (kubectl apply)"
# apply es declarativo: le das el estado que querés y Kubernetes hace lo
# necesario para llegar ahí. Si nada cambió, no hace nada.
if kubectl get deployment levantar-vuelo >/dev/null 2>&1; then
  kubectl apply -f k8s/app/
  # La imagen nueva se llama igual que la vieja, así que para Kubernetes el
  # Deployment no cambió. rollout restart reemplaza los pods de a uno (con la
  # estrategia del Deployment) y los nuevos arrancan con la imagen nueva.
  kubectl rollout restart deployment/levantar-vuelo
else
  kubectl apply -f k8s/app/
fi

paso "5/5 Esperar a que los pods estén disponibles (kubectl rollout status)"
kubectl rollout status deployment/levantar-vuelo --timeout=5m
# -o wide agrega la IP de cada pod y en qué nodo quedó
kubectl get pods -o wide

echo
echo "Listo. Probá: curl localhost:4080/health"
echo "Guía y experimentos: docs/kubernetes.md"
