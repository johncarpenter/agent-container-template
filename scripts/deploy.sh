#!/bin/bash
set -euo pipefail

# Usage: ./scripts/deploy.sh <agent-name> <project-dir> [options]
#
# Options:
#   --region=REGION          GCP region (default: us-central1)
#   --project=PROJECT        GCP project ID (default: current gcloud project)
#   --bucket=BUCKET          GCS bucket name (default: {project}-agents)
#   --min-instances=N        Minimum instances (default: 0)
#   --max-instances=N        Maximum instances (default: 5)
#   --image=IMAGE            Full image URL (default: build and push)
#   --dry-run                Print commands without executing

AGENT_NAME="${1:?Usage: $0 <agent-name> <project-dir> [options]}"
PROJECT_DIR="${2:?Usage: $0 <agent-name> <project-dir> [options]}"
shift 2

# Defaults
REGION="us-central1"
GCP_PROJECT=""
BUCKET=""
MIN_INSTANCES=0
MAX_INSTANCES=5
IMAGE=""
DRY_RUN=false

# Parse options
for arg in "$@"; do
  case "$arg" in
    --region=*) REGION="${arg#*=}" ;;
    --project=*) GCP_PROJECT="${arg#*=}" ;;
    --bucket=*) BUCKET="${arg#*=}" ;;
    --min-instances=*) MIN_INSTANCES="${arg#*=}" ;;
    --max-instances=*) MAX_INSTANCES="${arg#*=}" ;;
    --image=*) IMAGE="${arg#*=}" ;;
    --dry-run) DRY_RUN=true ;;
    *) echo "Unknown option: $arg"; exit 1 ;;
  esac
done

# Resolve GCP project
if [ -z "$GCP_PROJECT" ]; then
  GCP_PROJECT=$(gcloud config get-value project 2>/dev/null)
  if [ -z "$GCP_PROJECT" ]; then
    echo "Error: No GCP project configured. Use --project=PROJECT or run 'gcloud config set project PROJECT'"
    exit 1
  fi
fi

# Resolve bucket
if [ -z "$BUCKET" ]; then
  BUCKET="${GCP_PROJECT}-agents"
fi

# Resolve image
if [ -z "$IMAGE" ]; then
  IMAGE="us-docker.pkg.dev/${GCP_PROJECT}/agents/agent-runtime:latest"
fi

echo "=== Agent Runtime Deployment ==="
echo "Agent:     $AGENT_NAME"
echo "Project:   $GCP_PROJECT"
echo "Region:    $REGION"
echo "Bucket:    $BUCKET"
echo "Image:     $IMAGE"
echo ""

# 1. Validate project directory
if [ ! -d "$PROJECT_DIR" ]; then
  echo "Error: Project directory not found: $PROJECT_DIR"
  exit 1
fi

if [ ! -f "$PROJECT_DIR/CLAUDE.md" ] && [ ! -d "$PROJECT_DIR/.claude" ]; then
  echo "Warning: Project directory has no CLAUDE.md or .claude/ directory"
  echo "  This agent may not have any instructions configured."
  read -p "Continue anyway? [y/N] " -n 1 -r
  echo
  if [[ ! $REPLY =~ ^[Yy]$ ]]; then
    exit 1
  fi
fi

echo "1. Project directory validated"

# 2. Read agent.yaml for required secrets
ENV_REQUIRED=()
if [ -f "$PROJECT_DIR/agent.yaml" ]; then
  echo "   Found agent.yaml"
  # Extract env_required list (simple grep-based parsing)
  if grep -q "env_required:" "$PROJECT_DIR/agent.yaml"; then
    while IFS= read -r line; do
      var=$(echo "$line" | sed 's/^[[:space:]]*-[[:space:]]*//' | tr -d '"' | tr -d "'")
      if [ -n "$var" ]; then
        ENV_REQUIRED+=("$var")
      fi
    done < <(sed -n '/env_required:/,/^[^ ]/{ /^[[:space:]]*-/p; }' "$PROJECT_DIR/agent.yaml")
  fi
fi

# 3. Sync project to GCS
GCS_PATH="gs://${BUCKET}/${AGENT_NAME}"
echo "2. Syncing project to GCS: $GCS_PATH"

if [ "$DRY_RUN" = true ]; then
  echo "   [DRY RUN] gcloud storage cp -r ${PROJECT_DIR}/* ${GCS_PATH}/"
else
  # Ensure bucket exists
  gcloud storage buckets describe "gs://${BUCKET}" >/dev/null 2>&1 || \
    gcloud storage buckets create "gs://${BUCKET}" --location="$REGION"

  gcloud storage cp -r "${PROJECT_DIR}"/* "${GCS_PATH}/"
fi

# 4. Check secrets
if [ ${#ENV_REQUIRED[@]} -gt 0 ]; then
  echo "3. Checking required secrets: ${ENV_REQUIRED[*]}"
  for var in "${ENV_REQUIRED[@]}"; do
    SECRET_SUFFIX=$(echo "$var" | tr '[:upper:]' '[:lower:]' | tr '_' '-')

    # Check per-agent secret
    AGENT_SECRET="agent-runtime-${AGENT_NAME}-${SECRET_SUFFIX}"
    SHARED_SECRET="agent-runtime-shared-${SECRET_SUFFIX}"

    FOUND=false
    for secret_name in "$AGENT_SECRET" "$SHARED_SECRET"; do
      if gcloud secrets describe "$secret_name" --project="$GCP_PROJECT" >/dev/null 2>&1; then
        echo "   Found secret: $secret_name"
        FOUND=true
        break
      fi
    done

    if [ "$FOUND" = false ]; then
      echo "   WARNING: No secret found for $var"
      echo "   Expected: $AGENT_SECRET or $SHARED_SECRET"
      echo "   Create with: gcloud secrets create $SHARED_SECRET --project=$GCP_PROJECT"
      echo "                echo -n 'value' | gcloud secrets versions add $SHARED_SECRET --data-file=- --project=$GCP_PROJECT"
    fi
  done
else
  echo "3. No required secrets declared"
fi

# 5. Build and push image (if not using pre-built)
echo "4. Ensuring container image"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"

if [ "$DRY_RUN" = true ]; then
  echo "   [DRY RUN] docker build -t $IMAGE $REPO_DIR"
  echo "   [DRY RUN] docker push $IMAGE"
else
  # Ensure Artifact Registry repository exists
  gcloud artifacts repositories describe agents \
    --project="$GCP_PROJECT" --location=us >/dev/null 2>&1 || \
    gcloud artifacts repositories create agents \
      --project="$GCP_PROJECT" --location=us --repository-format=docker

  docker build -t "$IMAGE" "$REPO_DIR"
  docker push "$IMAGE"
fi

# 6. Deploy Cloud Run service
echo "5. Deploying Cloud Run service: $AGENT_NAME"

DEPLOY_CMD=(
  gcloud run deploy "$AGENT_NAME"
  --image="$IMAGE"
  --region="$REGION"
  --project="$GCP_PROJECT"
  --execution-environment=gen2
  --memory=2Gi
  --cpu=2
  --timeout=900
  --min-instances="$MIN_INSTANCES"
  --max-instances="$MAX_INSTANCES"
  --concurrency=10
  --session-affinity
  --set-env-vars="PROJECT_GCS_PATH=${GCS_PATH},GOOGLE_CLOUD_PROJECT=${GCP_PROJECT}"
  --no-allow-unauthenticated
)

if [ "$DRY_RUN" = true ]; then
  echo "   [DRY RUN] ${DEPLOY_CMD[*]}"
else
  "${DEPLOY_CMD[@]}"
fi

# 7. Print service URL
echo ""
echo "=== Deployment Complete ==="
if [ "$DRY_RUN" = false ]; then
  SERVICE_URL=$(gcloud run services describe "$AGENT_NAME" \
    --region="$REGION" --project="$GCP_PROJECT" \
    --format="value(status.url)" 2>/dev/null || echo "")
  if [ -n "$SERVICE_URL" ]; then
    echo "Service URL: $SERVICE_URL"
    echo ""
    echo "Test with:"
    echo "  curl ${SERVICE_URL}/health"
    echo "  curl -X POST ${SERVICE_URL}/messages -H 'Content-Type: application/json' -d '{\"prompt\": \"Hello\"}'"
  fi
else
  echo "[DRY RUN] No actual deployment performed"
fi
