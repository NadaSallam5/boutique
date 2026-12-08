# CI/CD Pipeline for Online Boutique

A CI/CD pipeline that takes a commit on GitHub to a running Pod on minikube, for four services of Google's [Online Boutique](https://github.com/GoogleCloudPlatform/microservices-demo).

## Contents

- [Architecture](#architecture)
- [Repository structure](#repository-structure)
- [CI/CD pipeline](#cicd-pipeline)
- [Dockerfiles explained](#dockerfiles-explained)
- [Kubernetes](#kubernetes)
- [How to run everything](#how-to-run-everything)
- [Live demo](#live-demo)
- [Troubleshooting](#troubleshooting)
- [Known limitations](#known-limitations)
- [Screenshots](#screenshots)

## Architecture

```mermaid
flowchart LR
    user([Browser]) -->|"HTTP boutique.local"| ing[NGINX Ingress<br/>ns: ingress-nginx]
    subgraph ns[Namespace: boutique]
        fe[frontend<br/>Go :8080]
        pc[productcatalogservice<br/>Go :3550]
        cur[currencyservice<br/>Node.js :7000]
        cart[cartservice<br/>C# .NET :7070]
        redis[(redis-cart<br/>Redis :6379)]
        fe -->|gRPC| pc
        fe -->|gRPC| cur
        fe -->|gRPC| cart
        cart -->|TCP| redis
    end
    ing -->|HTTP :8080| fe
```

| Service | Language | Port | Calls | Role |
|---|---|---|---|---|
| frontend | Go | 8080 | productcatalog, currency, cart | Web UI |
| productcatalogservice | Go | 3550 | none (reads `products.json`) | Product list |
| currencyservice | Node.js | 7000 | none | Currency conversion |
| cartservice | C# (.NET 10) | 7070 | redis-cart:6379 | Shopping cart |
| redis-cart | Redis 7 (stock image) | 6379 | none | Cart storage |

## Repository structure

```text
boutique/
├── services/
│   ├── frontend/                 # source, Dockerfile, Jenkinsfile
│   ├── productcatalogservice/    # source, Dockerfile, Jenkinsfile
│   ├── currencyservice/          # source, Dockerfile, Jenkinsfile, test/
│   └── cartservice/              # Jenkinsfile, src/ (Dockerfile), tests/
├── k8s/
│   ├── 00-namespace.yaml
│   ├── 10-redis-cart.yaml
│   ├── 20-productcatalogservice.yaml
│   ├── 21-currencyservice.yaml
│   ├── 22-cartservice.yaml
│   ├── 23-frontend.yaml
│   ├── 30-ingress.yaml
│   └── 40-networkpolicy.yaml
├── docs/screenshots/
└── README.md
```

## CI/CD pipeline

Each service has its own declarative `Jenkinsfile`.

```mermaid
flowchart TD
    dev([Developer]) -->|git push / merge PR| gh[(GitHub)]
    gh -.->|Poll SCM every ~2 min| co
    subgraph jenkins[Jenkins pipeline, one per service]
        co[1. Checkout<br/>TAG = short commit SHA] --> test[2. Test]
        test --> build[3. Build image]
        build --> scan[4. Trivy scan<br/>HIGH / CRITICAL]
        scan --> push[5. Push image]
        push --> deploy[6. Deploy<br/>kubectl set image]
        deploy --> verify[7. Verify<br/>rollout status, 180s]
    end
    push --> hub[(Docker Hub)]
    deploy --> k8s[minikube<br/>ns: boutique]
    hub -.->|image pull| k8s
    verify -->|success| done([New version running])
    verify -->|failure| undo[kubectl rollout undo]
    test -->|failure| stop([Build fails])
    scan -->|findings| stop
```

| Stage | What it does |
|---|---|
| Checkout | `checkout scm`, then `git rev-parse --short HEAD` becomes the image tag |
| Test | Runs unit tests; a failure stops the pipeline |
| Build image | `docker build -t nadakhaled55/<service>:<sha>` |
| Scan image | `trivy image --exit-code 1 --severity HIGH,CRITICAL --ignore-unfixed` |
| Push image | `docker login` with Jenkins credentials, push, `docker logout` |
| Deploy | `kubectl -n boutique set image deployment/<service> server=<image>:<sha>` |
| Verify | `kubectl -n boutique rollout status ... --timeout=180s` |

**Test commands**

| Service | Command | Tests |
|---|---|---|
| frontend | `go test ./...` | `money/`, `validator/` |
| productcatalogservice | `go test ./...` | `product_catalog_test.go` |
| currencyservice | `npm ci && npm test` | `test/basic.test.js` (currency data checks) |
| cartservice | `dotnet test` (in `tests/`) | `CartServiceTests.cs` |

**Pipeline behaviour**

- **Trigger:** `pollSCM('H/2 * * * *')` checks GitHub about every two minutes.
- **Tags:** images are tagged with the short commit SHA, never `latest`.
- **Scan policy:** `--ignore-unfixed` means only vulnerabilities that already have a fix fail the build.
- **Rollback:** if a run fails after the Deploy stage started, `kubectl rollout undo` restores the previous version.
- **Concurrency:** `disableConcurrentBuilds()` stops two runs of one service from overlapping.
- **Cleanup:** the local image is removed after every run.

## Dockerfiles explained

The Dockerfiles come from the original repository. All are **multi-stage**: one stage builds, and a smaller one runs.

| Service | Build stage | Runtime stage |
|---|---|---|
| frontend | `golang:1.27.3-alpine` | `gcr.io/distroless/static` |
| productcatalogservice | `golang:1.27.3-alpine` | `gcr.io/distroless/static` |
| currencyservice | `node:24.20.0-alpine` | `alpine:3.24.1` + `nodejs` |
| cartservice | `dotnet/sdk:10.0-noble` | `dotnet/runtime-deps:10.0-noble-chiseled` |

- **Dependencies first:** `go.mod`, `package*.json` or the `.csproj` is copied before the source, so Docker caches the dependency layer.
- **Go:** `CGO_ENABLED=0` builds a static binary; `-ldflags="-s -w"` strips debug data. The frontend also copies `templates/` and `static/`; the catalog copies `products.json`.
- **Node.js:** `python3`, `make` and `g++` exist only in the build stage, for native packages. Only production dependencies are installed.
- **.NET:** published as a self-contained, trimmed single file, running as `USER 1000`.
- **`EXPOSE` / `ENTRYPOINT`:** document the service port and set the process that starts.

## Kubernetes

Every Deployment has one replica, a `ClusterIP` Service, readiness and liveness probes, and resource limits.

| Workload | Probes | Requests (CPU / memory) | Limits (CPU / memory) |
|---|---|---|---|
| frontend | HTTP `/_healthz` | 100m / 64Mi | 200m / 128Mi |
| productcatalogservice | gRPC | 100m / 64Mi | 200m / 128Mi |
| currencyservice | gRPC | 100m / 64Mi | 200m / 128Mi |
| cartservice | gRPC | 100m / 128Mi | 300m / 256Mi |
| redis-cart | TCP | 100m / 64Mi | 200m / 128Mi |

### Security

- `runAsNonRoot: true` (UID 1000, Redis uses 999)
- `readOnlyRootFilesystem: true`, with `emptyDir` volumes for `/tmp` (and `/data` for Redis)
- `allowPrivilegeEscalation: false`, all Linux capabilities dropped
- `seccompProfile: RuntimeDefault`
- Docker Hub credentials are stored only in Jenkins; no secrets are in Git

### Ingress

`frontend-ingress` (class `nginx`) routes `http://boutique.local/` to `frontend:8080`.

### NetworkPolicy

All ingress and egress in the namespace is denied by default. Only these flows are allowed:

```mermaid
flowchart LR
    ic[ingress-nginx] -->|8080| fe[frontend]
    fe -->|3550| pc[productcatalogservice]
    fe -->|7000| cur[currencyservice]
    fe -->|7070| cart[cartservice]
    cart -->|6379| redis[(redis-cart)]
    all[All boutique pods] -.->|53 UDP/TCP| dns[kube-dns]
```

> NetworkPolicy is enforced only if the network plugin supports it, so minikube must start with `--cni=calico`.

## How to run everything

### 1. Prerequisites

- Docker, minikube and kubectl
- Jenkins with access to Docker and the cluster
- On the Jenkins agent: Git, Docker CLI, Go, Node.js and npm, .NET 10 SDK, Trivy, kubectl
- A Docker Hub account and this GitHub repository

### 2. Start the cluster

```bash
git clone https://github.com/NadaSallam5/boutique.git
cd boutique
minikube start --driver=docker --cpus=4 --memory=5120 --cni=calico
minikube addons enable ingress
```

> The brief recommends at least 6 GB of RAM (`--memory=6144`). I used 5120 MB because of my laptop's limited resources.

### 3. Push the first images

The manifests start from the tag `:init`. If you skip this step, the application Pods show `ImagePullBackOff` until each pipeline has run once. Run this once from the repository root (replace `nadakhaled55` everywhere if you use another Docker Hub account):

```bash
docker login

for s in frontend productcatalogservice currencyservice; do
  docker build -t nadakhaled55/$s:init services/$s
  docker push nadakhaled55/$s:init
done

docker build -t nadakhaled55/cartservice:init services/cartservice/src
docker push nadakhaled55/cartservice:init
```

### 4. Deploy to Kubernetes

```bash
kubectl apply -f k8s/
kubectl get pods -n boutique
```

> Re-applying the Deployment manifests later resets the images to `:init`.

### 5. Configure Jenkins

The Jenkinsfiles expect:

| Item | Value |
|---|---|
| Credential (Username with password) | ID `dockerhub-credentials` |
| Kubeconfig file | `/var/jenkins_home/.kube/config` |

If Jenkins runs in a container named `jenkins`, one way to connect it to minikube is:

```bash
docker network connect minikube jenkins
kubectl config view --minify --flatten \
  | sed 's#server: .*#server: https://minikube:8443#' > jenkins-kubeconfig
docker exec jenkins mkdir -p /var/jenkins_home/.kube
docker cp jenkins-kubeconfig jenkins:/var/jenkins_home/.kube/config
docker exec -u root jenkins chown -R jenkins:jenkins /var/jenkins_home/.kube
rm jenkins-kubeconfig   # contains cluster keys: never commit it
```

Create four **Pipeline** jobs using *Pipeline script from SCM* (Git, this repository, branch `*/main`):

| Job | Script Path |
|---|---|
| frontend | `services/frontend/Jenkinsfile` |
| productcatalogservice | `services/productcatalogservice/Jenkinsfile` |
| currencyservice | `services/currencyservice/Jenkinsfile` |
| cartservice | `services/cartservice/Jenkinsfile` |

Run each job **once by hand** so Jenkins registers the polling trigger. After that, pushes start the pipelines automatically.

> To build only the service that changed, add the Git behaviour *Polling ignores commits in certain paths* to each job, with an included region such as `services/frontend/.*`.

### 6. Open the shop

```bash
echo "$(minikube ip) boutique.local" | sudo tee -a /etc/hosts
```

Then open <http://boutique.local>.

### Git workflow

```bash
git checkout -b feature/my-change
git commit -am "Describe the change"
git push -u origin feature/my-change
# open a Pull Request on GitHub and merge it into main
```

## Live demo

1. Change one line of visible text in `services/frontend/templates/home.html`.
2. Commit and push to `main`.
3. Wait up to about two minutes for Jenkins to detect the commit.
4. When the pipeline is green, refresh <http://boutique.local>.

No manual action in Jenkins or kubectl is needed.

## Troubleshooting

| Problem | Check |
|---|---|
| `ImagePullBackOff` | The tag exists on Docker Hub and the repository is public |
| Pod not ready | `kubectl describe pod <pod> -n boutique` and `kubectl logs <pod> -n boutique` |
| Trivy stage fails | Update the base image or dependency named in the report |
| `boutique.local` does not open | Ingress addon is enabled and `/etc/hosts` is correct |
| Jenkins cannot reach the cluster | Kubeconfig path and Docker network (step 5) |

## Known limitations

- **Reduced shop:** recommendation, ad, shipping, checkout and shopping assistant services are not deployed. Home and product pages work. The **cart page shows an error** because it needs the shipping service, and checkout does not work.
- **SonarQube:** the analysis and quality gate stage is skipped because my laptop does not have enough resources to run SonarQube (it needs about 2 GB of RAM) alongside minikube and Jenkins. The project brief allows skipping it in this case.
- **Redis data** is stored in an `emptyDir`, so carts are lost when the Redis Pod restarts.
- **Not implemented (optional):** notifications and a Jenkins shared library.

## Screenshots

### 1. Clone the repository

The repository layout and Git remote.

![1. Clone the repository](docs/screenshots/git-clone.png)

### 2. Start minikube and create the namespace

minikube starts with Calico, then the `boutique` namespace is created.

![2. Start minikube and create the namespace](docs/screenshots/cluster-namespace.png)

### 3. First deployment

The manifests are applied. The application Pods show `ImagePullBackOff` because their images were not on Docker Hub yet.

![3. First deployment](docs/screenshots/first-deploy.png)

### 4. frontend pipeline

All stages green (build #9, started manually).

![4. frontend pipeline](docs/screenshots/pipeline-frontend.png)

### 5. productcatalogservice pipeline

All stages green, showing the Trivy scan command.

![5. productcatalogservice pipeline](docs/screenshots/pipeline-productcatalog.png)

### 6. currencyservice pipeline

All stages green, started automatically by an SCM change.

![6. currencyservice pipeline](docs/screenshots/pipeline-currency.png)

### 7. cartservice pipeline

All stages green, showing the push to Docker Hub.

![7. cartservice pipeline](docs/screenshots/pipeline-cart.png)

### 8. All Pods running

`kubectl get pods`, deployments and services in `boutique`.

![8. All Pods running](docs/screenshots/pods.png)

### 9. Ingress

`boutique.local` is added to `/etc/hosts` and returns `200 OK`.

![9. Ingress](docs/screenshots/ingress.png)

### 10. NetworkPolicy

Policies applied. A test Pod that is not allowed to reach `productcatalogservice` times out.

![10. NetworkPolicy](docs/screenshots/network-policy.png)

### 11. Shop in the browser

The home page at <http://boutique.local>.

![11. Shop in the browser](docs/screenshots/shop.png)

### 12. Rollback test

A deliberately broken image tag makes Verify fail, and the pipeline runs `kubectl rollout undo`.

![12. Rollback test](docs/screenshots/rollback.png)
