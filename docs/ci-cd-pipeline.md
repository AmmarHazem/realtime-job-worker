# CI/CD Pipeline: deploying to Kubernetes on every commit to `main`

## How production teams do it

Nobody runs `kubectl apply` by hand for every release. Manual applies are fine for learning, but they cause problems in production:
- Nothing records who deployed what.
- Laptops end up with cluster credentials.
- Staging and production drift apart.
- Rollbacks depend on whoever is on call remembering the right command.

Teams use one of two models.

**1. Push-based CI/CD.** A commit lands on `main` and CI runs `test → build image → push → kubectl set image / apply`. It's simple, and it's the right place to start.

**2. GitOps (Argo CD or Flux).** CI only builds and pushes the image, then commits the new image tag to a Git repo of manifests. A controller inside the cluster watches that repo and syncs the cluster to match. Git becomes the source of truth, rollback is `git revert`, and CI never holds cluster credentials. It's the usual choice for larger teams, but it's overkill on a single-node cluster.

We build model 1 first. The one habit worth taking from model 2 is tagging each image with the commit SHA instead of `latest`.

## The pipeline

```
push to main
   │
   ├─ job: test      → typecheck + tests for core, worker, frontend
   ├─ job: build     → buildx amd64 → push ammarhazem/job-worker-*:<sha>
   └─ job: deploy    → kubectl set image ... :<sha>  → rollout status (fail if unhealthy)
```

### Step 1: Secrets (in GitHub and DigitalOcean)

You need four repo secrets (Settings → Secrets and variables → Actions):

| Secret | What it is |
|---|---|
| `DOCKERHUB_USERNAME` | `ammarhazem` |
| `DOCKERHUB_TOKEN` | A Docker Hub **access token** (Account Settings → Security). Don't use your password. |
| `DIGITALOCEAN_ACCESS_TOKEN` | A DO API token. |
| `DO_CLUSTER_NAME` | `k8s-1-37-2-do-1-fra1` (check with `doctl kubernetes cluster list`). |

For the DO token, use a **custom-scope token with only Kubernetes access**, not a full read/write token. A leaked full-access token can delete your whole account's infrastructure.

### Step 2: The workflow file

`.github/workflows/deploy.yml`, in outline:

```yaml
name: deploy
on:
  push:
    branches: [main]

concurrency:            # two quick pushes shouldn't race each other
  group: deploy
  cancel-in-progress: false

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 24 }
      # npm ci + typecheck + test for core, worker, frontend

  build:
    needs: test
    runs-on: ubuntu-latest
    strategy:
      matrix:
        include:
          - { name: core,     file: core/Dockerfile,            image: job-worker-core }
          - { name: worker,   file: worker/Dockerfile,          image: job-worker-worker }
          - { name: frontend, file: frontend/Dockerfile.prod,   image: job-worker-frontend }
    steps:
      - uses: actions/checkout@v4
      - uses: docker/setup-buildx-action@v3
      - uses: docker/login-action@v3
        with:
          username: ${{ secrets.DOCKERHUB_USERNAME }}
          password: ${{ secrets.DOCKERHUB_TOKEN }}
      - uses: docker/build-push-action@v6
        with:
          context: .
          file: ${{ matrix.file }}
          platforms: linux/amd64
          push: true
          tags: ammarhazem/${{ matrix.image }}:${{ github.sha }}
          cache-from: type=gha
          cache-to: type=gha,mode=max

  deploy:
    needs: build
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: digitalocean/action-doctl@v2
        with: { token: "${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}" }
      - run: doctl kubernetes cluster kubeconfig save ${{ secrets.DO_CLUSTER_NAME }}
      - run: |
          kubectl apply -f k8s/job-worker.yaml
          kubectl -n job-worker set image deployment/core     core=ammarhazem/job-worker-core:${{ github.sha }}
          kubectl -n job-worker set image deployment/worker   worker=ammarhazem/job-worker-worker:${{ github.sha }}
          kubectl -n job-worker set image deployment/frontend frontend=ammarhazem/job-worker-frontend:${{ github.sha }}
          kubectl -n job-worker rollout status deployment/core     --timeout=180s
          kubectl -n job-worker rollout status deployment/worker   --timeout=180s
          kubectl -n job-worker rollout status deployment/frontend --timeout=180s
```

Key points:
- **The tag is the commit SHA.** Every deploy changes the pod spec, so Kubernetes always rolls out, with no `rollout restart` needed. `kubectl rollout undo` also works, because the previous ReplicaSet points at the previous SHA.
- **`rollout status` makes the job fail** if the new pods never become ready. A red CI run then means the deploy is broken, instead of CI turning green while the site is down.
- **Order matters:** `apply` first, then `set image`. The manifest still says `:latest`, so `apply` would otherwise revert the images on later runs. The cleaner fix is to put a placeholder tag in the manifest and substitute it in CI (`kustomize edit set image`). That's the next improvement after the first version works.
- **`concurrency`** stops two overlapping runs from fighting over the same rollout.

### Step 3: Problems specific to this setup

1. **The cluster is out of CPU, and `maxSurge: 0` makes deploys downtime-prone.** Core and frontend each stop their old pod before starting the new one. That's acceptable for a learning project, but it's a real gap in the pipeline. A second node (or smaller resource requests) is the proper fix.
2. **Core ignores SIGTERM**, so each rollout waits the full 30s for core to die. Wire up its shutdown handler (abort controller, `server.close()`, `redis.quit()`, `pool.end()`, `process.exit(0)`) before relying on this pipeline.
3. **`kubectl apply` on every run** also re-applies the Secret and StatefulSets. That's fine, because applying an unchanged object is a no-op. The worker's `replicas` field is deliberately absent, so a run won't reset user-chosen scaling.
4. **Public cluster API:** DO's API server is reachable from GitHub's runners, so this works without VPNs. Limiting who can reach it is a hardening step for later.
5. **Don't deploy PRs.** The `on: push: branches: [main]` trigger handles that. Add a separate `pull_request` workflow that only runs `test` and builds without pushing.

### Step 4: Verify

After the first run: `kubectl -n job-worker get pods`, then `kubectl -n job-worker rollout history deployment/core`. You should see revisions that map to commit SHAs.

## Where to go next
- Environments (staging, then production behind a manual approval gate).
- Image scanning (Trivy) in the `build` job.
- Migrating to Argo CD once there are several services or environments.
