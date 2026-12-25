#!/bin/sh
# Deploys the push gateway to Cloud Run. From the repo root:
#   PROJECT=my-project APNS_KEY_ID=ABC123DEFG APNS_TEAM_ID=TEAM123456 [REGION=us-central1] [SERVICE=tg-push] [ACCOUNT=me@example.com] push/deploy.sh
# The APNs key itself is a Secret Manager secret (tg-push-apns-key), added once by hand: see push/README.md.
set -eu
: "${PROJECT:?set PROJECT to the Google Cloud project}" "${APNS_KEY_ID:?set APNS_KEY_ID}" "${APNS_TEAM_ID:?set APNS_TEAM_ID}"
REGION=${REGION:-us-central1}
SERVICE=${SERVICE:-tg-push}
REPO=${REPO:-tg-push}
SECRET=${SECRET:-tg-push-apns-key}
TOPIC=${APNS_TOPIC:-com.thoseguys.mobile}
SA=$SERVICE@$PROJECT.iam.gserviceaccount.com
IMAGE=$REGION-docker.pkg.dev/$PROJECT/$REPO/push:$(git rev-parse --short HEAD 2>/dev/null || date +%s)
g() { gcloud "$@" --project="$PROJECT" ${ACCOUNT:+--account="$ACCOUNT"}; }

g secrets describe "$SECRET" >/dev/null # stops here when the key isn't there yet
# its own identity, which can read that one secret and nothing else in the project
g iam service-accounts describe "$SA" >/dev/null 2>&1 || g iam service-accounts create "$SERVICE" --display-name="Those guys push gateway"
g secrets add-iam-policy-binding "$SECRET" --member="serviceAccount:$SA" --role=roles/secretmanager.secretAccessor >/dev/null
g artifacts repositories describe "$REPO" --location="$REGION" >/dev/null 2>&1 ||
  g artifacts repositories create "$REPO" --repository-format=docker --location="$REGION"
g builds submit . --config=push/cloudbuild.yaml --substitutions=_IMAGE="$IMAGE"
g run deploy "$SERVICE" --image="$IMAGE" --region="$REGION" --allow-unauthenticated --service-account="$SA" \
  --min-instances=0 --max-instances=2 --concurrency=200 --timeout=30 --cpu=1 --memory=256Mi \
  --set-secrets=APNS_KEY="$SECRET":latest --set-env-vars=APNS_KEY_ID="$APNS_KEY_ID",APNS_TEAM_ID="$APNS_TEAM_ID",APNS_TOPIC="$TOPIC"
echo "Push gateway: $(g run services describe "$SERVICE" --region="$REGION" --format='value(status.url)')"
