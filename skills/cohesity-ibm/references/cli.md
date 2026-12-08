# Cohesity and IBM: command-line examples

Sections: [1 Self-managed cluster](#1-self-managed-cluster) · [2 Claim to IBM Defender DMS](#2-claim-to-ibm-defender-dms) · [3 Agents](#3-agents) · [4 Kubernetes (IKS)](#4-kubernetes-iks) · [5 Getting images](#5-getting-images) · [6 BRS: CLI, Terraform, Helm](#6-brs-cli-terraform-helm)

**How to read the labels.** Each example has one provenance line:
- `Tested: <version>` means the example was run against that version.
- `Tested: <date>` means it was run on that date.
- `From docs, not run` means it has not been run. Check it before relying on it.

Every value in `<ANGLE_BRACKETS>` is a placeholder. Never put real passwords, tokens or IP addresses in a command that is saved or shared. Take secrets from the environment.

Versions: 7.1.2 and 7.2.x ended support on 8 Jun 2026. Only 7.3.x and 7.4.x are supported. An example tested on an older version shows the command shape; check it on 7.4.1.

---

## 1. Self-managed cluster

Applies to Cohesity DataProtect and to IBM Storage Defender Data Protect. They use the same images and the same CLI.

### 1.1 Get `iris_cli` onto a workstation

Tested: Data Protect (build not recorded, run Oct 2023)

```bash
# Every cluster serves its own CLI. Other builds: darwin-x86_64, windows-x86_64/iris_cli.exe
curl -k https://<CLUSTER_VIP>/files/bin/cli/linux-x86_64/iris_cli -o iris_cli
chmod 755 iris_cli
./iris_cli -server=<CLUSTER_VIP>
```

### 1.2 Sign in to `iris_cli` on a node

Tested: 7.1 (`7.1_release-20230922`)

```bash
ssh -p 2222 support@<CLUSTER_VIP>   # support SSH listens on 2222
iris_cli -username <USERNAME>       # prompts for the password
```

### 1.3 Create a single-node VE cluster (OpenShift VE, `cluster create`)

From docs, not run: Cohesity Virtual Edition on OpenShift setup guide, 7.4.1

```bash
# One node, so metadata fault tolerance is 0 and there is no VIP.
iris_cli cluster create node-ips=<NODE_IP> subnet-mask=<SUBNET_MASK> \
  subnet-gateway=<GATEWAY_IP> dns-server-ips=<DNS_IP> ntp-servers=<NTP_SERVER> \
  name=<CLUSTER_NAME> metadata-fault-tolerance=0
```

The cluster takes up to 5 minutes to come up.

### 1.4 Create a single-node ROBO on KVM (`virtual-robo-create`)

From docs, not run: Cohesity Virtual Edition on RHEL setup guide, 7.4.1

```bash
# The guide gives no UI wizard for this; the CLI is the documented way.
# vips= is optional. Leave it out for one node: there is nowhere to fail over to.
# apps-subnet must be an unused private range, /12 to /24, that clashes with nothing routed.
iris_cli cluster virtual-robo-create name=<CLUSTER_NAME> \
  apps-subnet=<APPS_SUBNET> apps-subnet-mask=<APPS_MASK> \
  domain-names=<DOMAIN> node-ips=<NODE_IP> subnet-gateway=<GATEWAY_IP> \
  subnet-mask=<SUBNET_MASK> hostname=<CLUSTER_FQDN> ntp-servers=<NTP_SERVER> \
  dns-server-ips=<DNS_IP> node-ids=<NODE_ID>
```

The guide does not say how to read a fresh node's ID.

### 1.5 Check cluster health

From docs, not run: Cohesity Virtual Edition on OpenShift setup guide and the RHEL guide CLI appendix, 7.4.1

```bash
iris_cli cluster status   # all services should be running
iris_cli node list        # nodes in the cluster
iris_cli cluster info     # cluster details
```

### 1.6 Replace the cluster SSL certificate

Tested: version not recorded

```bash
# 1. Make a key and a self-signed certificate whose SAN holds the FQDN, short name and IP.
#    Kubernetes registration needs a certificate with a SAN field.
openssl req -out cert_req.csr -newkey rsa:2048 -nodes -keyout cluster.key -config cert_req.conf
openssl x509 -req -in cert_req.csr -signkey cluster.key -out cluster.crt -days 365 -sha256 -extfile san.conf
#    san.conf holds: subjectAltName = DNS:<CLUSTER_FQDN>,DNS:<CLUSTER_SHORT_NAME>,IP:<CLUSTER_VIP>

# 2. Load it, then restart the services that serve it.
iris_cli -username admin
cluster rm-ssl-cert
cluster update-ssl-certificate ssl-certificate=cluster.crt ssl-cert-private-key=cluster.key
cluster restart-services service-names=iris
cluster restart-services service-names=bridge   # sign in again first; the iris restart drops the session

# 3. Check from outside.
echo | openssl s_client -showcerts -servername <CLUSTER_VIP> -connect <CLUSTER_VIP>:443 2>/dev/null | openssl x509 -inform pem -noout -text
```

### 1.7 Set a gflag

Tested: 7.1

```bash
# Example: allow archival recovery through a Hybrid Extender tenant.
iris_cli cluster update-gflag gflag-name="iris_ui_flags" \
  gflag-value="irisExecAllowBifrostTenantArchivalRecovery=true" \
  service-name=iris reason="<WHY>"
# A gflag takes effect only after its service restarts (1.8).
```

### 1.8 Restart a cluster service

Tested: 7.1

```bash
iris_cli -username <USERNAME>
cluster restart-services service-names=iris
# Expected: "Success: Restarting the cluster services [iris] ..."
```

### 1.9 Install a VE on RHEL KVM with `kvm_install.sh`

From docs, not run: Cohesity `kvm_install.sh` (7.4.1) and the RHEL setup guide

```bash
# Run as root. Needs qemu-img, virt-install, virsh, bc and rsync, and libvirtd running.
# The qemu user must be able to read the image and the script.
# -c clones the template to -b. Leave -c out to import -b directly.
# -x metadata GB (min 500), -y data GB (min 1000). Metadata must be smaller than data.
# -l small (4 vCPU/32 GB) | medium (12/32, default) | large (24/64) | oci (16/64)
# -t true makes thin qcow2 files. They grow to full size and never shrink.
./kvm_install.sh -n <NODE_NAME> -i <HOST_INTERFACE> \
  -c /images/cohesity-kvm-robo-7.4.1_release-20260723_91509e0b.qcow2 \
  -b /vms/<NODE_NAME>-boot.qcow2 \
  -m /meta/<NODE_NAME>-meta.qcow2 -x 500 \
  -d /data/<NODE_NAME>-data.qcow2 -y 1000 \
  -t false -l small
```

- The script starts the VM at once with a random MAC. On IBM Cloud VPC bare metal, VPC drops frames from a MAC it did not assign. Edit a local copy to add `,mac=<VPC_MAC>` to the network parameter before you run it.
- It attaches the VM with macvtap in bridge mode on `-i`. VNC listens on that interface's IP. With no host IP there, use `virsh console`.

### 1.10 First boot of a KVM VE: console and IP

From docs, not run: Cohesity Virtual Edition on RHEL setup guide, 7.4.1

```bash
virsh -c qemu:///system console <NODE_NAME>   # log in as the cohesity user
ip -br address show bond0                      # DHCP address, if any
# Static IP: add MTU=1500, IPADDR, GATEWAY and PREFIX to
# /etc/sysconfig/network-scripts/ifcfg-bond0, then restart networking.
```

### 1.11 Import a VE image into OpenShift Virtualization

From docs, not run: Cohesity Virtual Edition on OpenShift setup guides (single node and clustered), 7.4.1

```bash
# Creates the boot-disk DataVolume from a local qcow2. Guide sizes: boot 250 GiB.
# Multi-node guide adds --force-bind.
virtctl image-upload dv cohesity-ve-root-dv \
  --size=250Gi \
  --image-path=<PATH_TO_QCOW2> \
  --storage-class=<STORAGE_CLASS> \
  --access-mode=ReadWriteOnce
```

- The guide does not name the image. The best guess is the Virtual Robo KVM qcow2 for one node. Cohesity has not confirmed it.
- Each node needs its own clone of this DataVolume. One RWO volume cannot boot several VMs.
- RWO disks mean the VE cannot live-migrate.

---

## 2. Claim to IBM Defender DMS

DMS (Data Management Service, `storage-defender.ibm.com`) is IBM's instance of Cohesity Helios.

### 2.1 Claim with `claim_to_ibm.sh`

Tested: Data Protect (build not recorded, runs Oct 2023 and Jan 2024)

```bash
# Get claim_to_ibm.tar from IBM Docs (https://www.ibm.com/docs/en/SSDR5G6_prod/defender/claim_to_ibm.tar).
# Run from any Linux, macOS or WSL host that reaches the cluster. The cluster must exist first,
# or it fails with "This node is not part of a Cluster".
tar xvf claim_to_ibm.tar
./claim_to_ibm.sh -s=<CLUSTER_VIP>
# It fetches iris_cli, points the cluster's Helios gflags at usea-prod.storage-defender.ibm.com,
# and restarts iris and eagle_agent. Then open https://<CLUSTER_VIP>/ and finish the claim in the UI.
```

The DMS guide (Aug 2026, p29–31) now lists this script only for clusters older than 7.1.1.

### 2.2 Claim with a token

Tested: Data Protect 7.2.1 (Defender 2.0.13)

```bash
# 1. In DMS: Clusters > Tokens > Create. Copy the token before closing the window.
# 2. On the cluster:
iris_cli -username admin
cluster update-feature-flag feature-flag-name=heliosTokenClaimEnabled \
  is-approved=true is-ui-feature=true reason="Use token based claim"
cluster register token=<CLAIM_TOKEN>
```

- The DMS guide (Aug 2026, p29) names the flag `datamanagementserviceTokenClaimEnabled`, says the flag is not needed from 7.2, and pastes the token in the cluster UI instead. Try the UI first on 7.3 or 7.4.
- Claim with the cluster management account first registered with Defender. No other account works.

### 2.3 Check the cluster can reach DMS

Tested: Data Protect (build not recorded)

```bash
# Run as support on a node. Prints "It's up" or "It's down".
(echo > /dev/tcp/usea-prod.storage-defender.ibm.com/443) >/dev/null 2>&1 && echo "It's up" || echo "It's down"
```

---

## 3. Agents

Ports: agent TCP 50051. Linux agents also TCP 59999. Agent installers are served by the cluster or the Hybrid Extender at `/files/bin/installers/`. To register an agent after install, see `api.md` section 1.

### 3.1 Linux: download from the cluster and install as root

Tested: 7.1

```bash
dnf install -y rsync nfs-utils lsof wget
firewall-cmd --permanent --add-port=50051/tcp
firewall-cmd --permanent --add-port=59999/tcp
firewall-cmd --reload
curl -k "https://<CLUSTER_VIP>/files/bin/installers/cohesity_agent_7.1_linux_x64_installer" \
  -o cohesity_agent_7.1_linux_x64_installer
chmod +x cohesity_agent_7.1_linux_x64_installer
# -S/-G run as root:root; -c 0 = the user already exists; -I /opt = install dir; -y = yes to all
./cohesity_agent_7.1_linux_x64_installer -- --install -S root -G root -c 0 -I /opt -y
```

The file name carries the cluster version. List `/files/bin/installers/` on your cluster for the right name.

### 3.2 Linux: install as a non-root user

Tested: 7.1

```bash
# The installer creates the user and a sudoers entry limited to the commands the agent needs.
./cohesity_agent_7.1_linux_x64_installer -- --install -S cohesity_user -G cohesity -I /opt -y
```

If you manage sudoers yourself, the minimum is:

```
cohesity_user ALL=(ALL) NOPASSWD:ALL
Defaults:cohesity_user !requiretty
```

The installer's own entry is narrower (named binaries only). Prefer it.

### 3.3 Linux: install the RPM from a file share

Tested: 6.8.1_u4

```bash
dnf install -y nfs-utils
mkdir -p /mnt/nfs-agents
mount -t nfs -o vers=3,proto=tcp,hard <NFS_SERVER>:/Agents /mnt/nfs-agents
rpm -i /mnt/nfs-agents/el-cohesity-agent-6.8.1_u4-1.x86_64.rpm
firewall-cmd --add-port=50051/tcp --add-port=111/tcp --add-port=2049/tcp
firewall-cmd --runtime-to-permanent
umount /mnt/nfs-agents
```

### 3.4 Linux: control the agent service

Tested: 7.1

```bash
sudo /opt/cohesityagent/software/crux/bin/cohesity_linux_agent.sh status   # also start | stop | version
```

### 3.5 Linux: uninstall

From docs, not run: Cohesity agent install steps (listed with no output), 7.1

```bash
./cohesity_agent_7.1_linux_x64_installer -- --full-uninstall -y
```

### 3.6 Windows: silent install

Tested: 7.1

```powershell
# Pick one /type. It applies to a fresh install only, not an upgrade.
#   onlyagent  - agent service only. For virtual machines.
#   volcbt     - agent + volume CBT. Physical server, no SQL. Needs a restart.
#   allcbt     - agent + volume CBT + file system CBT. Physical server with SQL. Needs a restart.
Start-Process -FilePath .\Cohesity_Agent_Installer.exe `
  -ArgumentList "/type=onlyagent /verysilent /suppressmsgboxes /norestart"
```

Get the installer from `https://<CLUSTER_VIP>/files/bin/installers/` or through the API (`api.md` 1.5).

### 3.7 Windows: firewall and service check

Tested: 7.1

```powershell
New-NetFirewallRule -Group 'Cohesity' -DisplayName 'Cohesity Agent Management' `
  -Profile 'Private' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 50051
Get-Service -Name "Cohesity Agent Service"
```

If registration fails with `kTransportError ... Failed to resolve server name`, the cluster cannot resolve the host's FQDN. Fix DNS or register by IP.

---

## 4. Kubernetes (IKS)

Ports: Cohesity nodes to the API server port; Cohesity nodes to workers on TCP 32000 to 32000 + number of workers (NodePorts 30000–32767 in older notes); cluster to the Cohesity VIPs on TCP 3000 (Velero S3). No NAT on the path. The source itself is registered in the UI under Data Protection > Sources, with the API endpoint, the token and the image locations.

### 4.1 Service account and long-lived token

Tested: 6.8.1_u5 Datamover

```bash
ibmcloud ks cluster config --cluster <CLUSTER_NAME>
kubectl create serviceaccount cohesity -n default
kubectl create clusterrolebinding cohesity-admin --clusterrole=cluster-admin \
  --serviceaccount=default:cohesity   # Cohesity requires cluster-admin; custom roles are Early Access
kubectl apply -f - <<EOF
apiVersion: v1
kind: Secret
metadata:
  name: cohesity-token
  annotations:
    kubernetes.io/service-account.name: cohesity
type: kubernetes.io/service-account-token
EOF
kubectl describe secrets -n default cohesity-token | grep token: | awk '{print $2}' | head -1   # paste into the source form
```

### 4.2 Push the Datamover image to IBM Container Registry

Tested: 6.8.1_u5

```bash
# There is no public fallback for the Datamover image. The cluster must be able to pull it.
docker load --input cohesity-datamover-<VERSION>.tar
docker tag cohesity-datamover:<VERSION> us.icr.io/<ICR_NAMESPACE>/cohesity-datamover:<VERSION>
ibmcloud cr login --client docker
docker push us.icr.io/<ICR_NAMESPACE>/cohesity-datamover:<VERSION>
```

### 4.3 Let the Cohesity namespace pull from ICR

Tested: 6.8.1_u5

```bash
# Registration creates namespace cohesity-<CLUSTER_ID>. Copy the ICR pull secret into it.
NS=cohesity-<CLUSTER_ID>
kubectl get secret all-icr-io -n default -o yaml | sed "s/default/$NS/g" | kubectl create -n $NS -f -
kubectl patch -n $NS serviceaccount/default -p '{"imagePullSecrets":[{"name":"all-icr-io"}]}'
```

### 4.4 Find the Datamover ports to open

From docs, not run: Cohesity 7.4.1 `Container/register.htm`

```bash
kubectl get services -n cohesity-<CLUSTER_ID>   # one Service per worker; open each port from the Cohesity nodes
```

---

## 5. Getting images

### 5.1 Get an HTTP link from IBM DSW (Defender Data Protect)

Tested: 24 Sep 2026

1. Open `https://www.ibm.com/isc/esd/dswdown/home` with your IBM ID.
2. Under Search options, set Download method to **HTTP**, not Download Director.
3. Open the eAssembly, for example `G0JLSEN` (Data Protect 7.4.1 in Defender 2.2.1). Tick one image. Press Download now, then **cancel** the browser download.
4. In Chrome's Downloads page, right-click the file and choose Copy link address. It is a `https://dsw-bld.dhe.ibm.com/sdfdl/v2/fulfill/...` URL.

The link carries a ticket and expires. Never commit it. It works from an IBM Cloud VSI with a public gateway; it does not need the IBM network. Rename the downloaded file to the name Cohesity publishes.

### 5.2 Cohesity public artifact URLs (no sign-in)

Tested: 24 Sep 2026

```bash
# The downloads page needs a Cohesity sign-in, but the file links do not.
BASE=https://www.downloads.cohesity.com/artifacts/7.4.1/20260723-171657/release_full
curl -fLO "$BASE/vm_robo_image_kvm/kvm_install.sh"
# Other 7.4.1 paths under $BASE:
#   vm_robo_image_kvm/cohesity-kvm-robo-7.4.1_release-20260723_91509e0b.qcow2   (Virtual Robo KVM)
#   vm_edition_image_kvm/cohesity-kvm-7.4.1_release-20260723_91509e0b.qcow2     (Cluster VE KVM)
#   oci-image/cohesity-oci-7.4.1_release-20260723_91509e0b.qcow2               (OCI)
```

### 5.3 Download a large image fast on a VSI

Tested: 24 Sep 2026

```bash
# One stream from the IBM DSW server gives about 100 KB/s. 16 connections from a VSI gave 7–25 MiB/s.
aria2c -x16 -s16 -k 64M --file-allocation=none -o robo.qcow2 '<DOWNLOAD_URL>'
rclone copyto --s3-chunk-size 128M --s3-upload-concurrency 16 robo.qcow2 <RCLONE_REMOTE>:<BUCKET>/<KEY>
```

rclone uses COS HMAC keys from `.env`. An IAM API key alone gave `403 AccessDenied`.

### 5.4 Queue a download on a worker VSI

Tested: 24 Sep 2026

```bash
# The worker VSI polls staging/jobs.txt every minute: download, check SHA-256, upload, mark done.
# Line format: <url>|<destination key>|<sha256 or ->
rclone cat <RCLONE_REMOTE>:<BUCKET>/staging/jobs.txt > /tmp/jobs.txt
echo '<URL>|cohesity-7.4.1/<FILE>|<SHA256>' >> /tmp/jobs.txt
rclone copyto /tmp/jobs.txt <RCLONE_REMOTE>:<BUCKET>/staging/jobs.txt
# Progress: staging/worker.log (written at the end of each pass). Done markers: staging/done/<id>.
```

### 5.5 Verify a download

Tested: 24 Sep 2026

```bash
sha256sum cohesity-kvm-robo-7.4.1_release-20260723_91509e0b.qcow2   # macOS: shasum -a 256
# Expected for Virtual Robo KVM 7.4.1:
# 57b8dec187b827b290713d307e62f75200eaad03d4e5e28d2d65f5fb3d3b4e38
```

IBM's Defender 2.2.1 ROBO KVM file gave this same hash. Cohesity publishes the other 7.4.1 checksums.

---

## 6. BRS: CLI, Terraform, Helm

IBM Cloud Backup and Recovery. Service name `backup-recovery`. Nothing in this section has been run.

### 6.1 Install and point the CLI plug-in

From docs, not run: IBM Cloud docs `backup-recovery-cli-intro` (2026-09-08)

```bash
ibmcloud plugin install backup-recovery   # one older page says "baas"; the CLI reference uses backup-recovery
ibmcloud backup-recovery config set service-url https://<INSTANCE_ID>.<REGION>.backup-recovery.cloud.ibm.com/v2
ibmcloud backup-recovery protection-group --help   # flag names are not recorded here; read them first
```

Command groups: `protection-source`, `protection-policy`, `protection-group`, `protection-group-run`, `recovery`, `data-source-connection`, `data-source-connector`, `connector-agent`, `agent-upgrade-task`, `agent-download`, `management-console`.

### 6.2 Read an instance's endpoints

From docs, not run: IBM Cloud docs `endpoints` (2025-08-27)

```bash
ibmcloud resource service-instance <INSTANCE_NAME> --output json | jq '.[0].extensions.endpoints'
```

### 6.3 Create an instance with Terraform

From docs, not run: IBM Cloud docs `terraform-using` (2026-03-17), `instance-creation`; provider IBM-Cloud/ibm v2.6.2

```hcl
# The Key Protect key can only be set at creation. The IAM authorisation
# (Backup and Recovery Service -> Key Protect, Reader) must exist first.
resource "ibm_resource_instance" "brs" {
  name              = "<INSTANCE_NAME>"
  service           = "backup-recovery"
  plan              = "premium"
  location          = "<REGION>"
  resource_group_id = "<RESOURCE_GROUP_ID>"
  parameters = {
    "kms-root-key-crn" = "<KMS_ROOT_KEY_CRN>"
  }
}
```

### 6.4 Read BRS objects with Terraform

From docs, not run: IBM Cloud docs `terraform-using` (2026-03-17); provider `website/docs`

```hcl
# Every ibm_backup_recovery_* resource and data source takes x_ibm_tenant_id.
# instance_id + region on the block wins over BACKUP_RECOVERY_ENDPOINT.
data "ibm_backup_recovery_protection_policies" "all" {
  x_ibm_tenant_id = "<TENANT_ID>/"   # the value ends in "/"
  instance_id     = "<INSTANCE_ID>"
  region          = "<REGION>"
}
```

For a whole set-up use the modules `terraform-ibm-modules/backup-recovery/ibm` and `terraform-ibm-modules/iks-ocp-backup-recovery/ibm`.

### 6.5 Deploy the Kubernetes Data Source Connector (IKS or ROKS)

From docs, not run: IBM Cloud docs `deploy_data_source_connector` (2026-07-31); chart 7.3.12 in Sep 2026

```bash
# No registry login needed. Each install or upgrade needs a fresh registration token from the instance UI.
helm upgrade --install brs-ds-connector oci://icr.io/brs-charts/brs-ds-connector-chart \
  --version <CHART_VERSION> \
  -n ibm-brs-data-source-connector --create-namespace \
  --set secrets.registrationToken=<REGISTRATION_TOKEN>
```
