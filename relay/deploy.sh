#!/bin/sh
# Deploys the Phone access relay to Cloud Run. From the repo root:
#   PROJECT=my-project [REGION=us-central1] [SERVICE=tg-relay] [ACCOUNT=me@example.com] relay/deploy.sh
set -eu
: "${PROJECT:?set PROJECT to the Google Cloud project}"
REGION=${REGION:-us-central1}
SERVICE=${SERVICE:-tg-relay}
REPO=${REPO:-tg-relay}
IMAGE=$REGION-docker.pkg.dev/$PROJECT/$REPO/relay:$(git rev-parse --short HEAD 2>/dev/null || date +%s)
g() { gcloud "$@" --project="$PROJECT" ${ACCOUNT:+--account="$ACCOUNT"}; }

g artifacts repositories describe "$REPO" --location="$REGION" >/dev/null 2>&1 ||
  g artifacts repositories create "$REPO" --repository-format=docker --location="$REGION"
g builds submit . --config=relay/cloudbuild.yaml --substitutions=_IMAGE="$IMAGE"
# One instance, always: the relay pairs a computer with its phones in memory, so two instances would split them.
# 3600 s is Cloud Run's longest request; sockets are cut there and both ends reconnect.
g run deploy "$SERVICE" --image="$IMAGE" --region="$REGION" --allow-unauthenticated \
  --min-instances=1 --max-instances=1 --concurrency=1000 --timeout=3600 --cpu=1 --memory=512Mi
# Cloud Run keeps an old revision's instance alive for the sockets already open on it (up to the 3600 s timeout), so a
# computer would stay on the old relay while phones reach the new one and see it offline. Deleting the old revisions
# closes those sockets; the computers reconnect to the new one within seconds.
LATEST=$(g run services describe "$SERVICE" --region="$REGION" --format='value(status.latestReadyRevisionName)')
for r in $(g run revisions list --service="$SERVICE" --region="$REGION" --format='value(metadata.name)'); do
  [ "$r" = "$LATEST" ] || g run revisions delete "$r" --region="$REGION" --quiet
done
echo "Relay: $(g run services describe "$SERVICE" --region="$REGION" --format='value(status.url)')"
