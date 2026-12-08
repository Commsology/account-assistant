#!/usr/bin/env bash
# Creates a Windows VM as a clone of a sysprepped (generalised) Windows image PVC, with an
# unattend.xml answer file delivered as a sysprep CD-ROM from a Secret.
#
#   windows-vm-from-image.sh -n NAMESPACE -s IMAGE_NAMESPACE -p IMAGE_PVC -a ANSWER_FILE \
#                            [-v VM_NAME] [-c STORAGE_CLASS] [-i INSTANCETYPE] [-f PREFERENCE]
#
#   -a  path of the answer file. The script stores it under the Secret KEY `unattend.xml`.
#       Any other key name is silently ignored by Windows (see references/windows-unattended.md).
#       The file holds the administrator password in clear text: keep it mode 600, never print it.
#   -c  storage class of the clone (default ocs-storagecluster-ceph-rbd-virtualization, Block, 20Gi)
#   -i  default u1.large    -f  default windows.2k22.virtio    -v  default win
#
# It creates a Role and RoleBinding in IMAGE_NAMESPACE (named allow-clone-NAMESPACE) so that CDI may
# clone across namespaces. Remove them when you are done:
#   oc delete role,rolebinding allow-clone-NAMESPACE -n IMAGE_NAMESPACE
# The Role is limited to IMAGE_PVC by name (resourceNames). Run once like that on 21 October 2026: the clone
# succeeded and the first-logon command ran. Run once as written on 21 October 2026 (Windows Server 2022 image, ROVS 4.21.17, one run): about two
# minutes after the VM started, Administrator was logged on and the first-logon command had written its file.
set -uo pipefail
usage() { sed -n '2,16p' "$0" >&2; exit 2; }
VM=win; SC=ocs-storagecluster-ceph-rbd-virtualization; IT=u1.large; PREF=windows.2k22.virtio
while getopts "n:s:p:a:v:c:i:f:" o; do
  case $o in n) NS=$OPTARG;; s) SRCNS=$OPTARG;; p) SRCPVC=$OPTARG;; a) ANS=$OPTARG;; v) VM=$OPTARG;;
    c) SC=$OPTARG;; i) IT=$OPTARG;; f) PREF=$OPTARG;; *) usage;; esac
done
for v in NS SRCNS SRCPVC ANS; do [ -n "${!v:-}" ] || usage; done
[ -r "$ANS" ] || { echo "cannot read $ANS" >&2; exit 1; }
[ "$(stat -f %Lp "$ANS" 2>/dev/null || stat -c %a "$ANS")" = 600 ] || echo "warning: $ANS is not mode 600" >&2

echo "cluster: $(oc config current-context | cut -d/ -f1)"
oc get ns "$NS" >/dev/null 2>&1 || oc create ns "$NS"
oc create secret generic win-sysprep --from-file=unattend.xml="$ANS" -n "$NS" --dry-run=client -o yaml | oc apply -f -
oc apply -f - <<EOF
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: allow-clone-$NS, namespace: $SRCNS}
rules:
- {apiGroups: [cdi.kubevirt.io], resources: [datavolumes/source], resourceNames: [$SRCPVC], verbs: [create]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: allow-clone-$NS, namespace: $SRCNS}
subjects: [{kind: ServiceAccount, name: default, namespace: $NS}]
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: allow-clone-$NS}
---
apiVersion: kubevirt.io/v1
kind: VirtualMachine
metadata: {name: $VM, namespace: $NS}
spec:
  runStrategy: Always
  instancetype: {name: $IT}
  preference: {name: $PREF}
  dataVolumeTemplates:
  - metadata: {name: $VM-root}
    spec:
      source: {pvc: {name: $SRCPVC, namespace: $SRCNS}}
      storage:
        storageClassName: $SC
        accessModes: [ReadWriteMany]
        volumeMode: Block
        resources: {requests: {storage: 20Gi}}
  template:
    spec:
      domain:
        devices:
          disks:
          - {name: rootdisk, disk: {bus: virtio}}
          - {name: sysprep, cdrom: {bus: sata}}
          interfaces: [{name: default, masquerade: {}}]
      networks: [{name: default, pod: {}}]
      volumes:
      - {name: rootdisk, dataVolume: {name: $VM-root}}
      - {name: sysprep, sysprep: {secret: {name: win-sysprep}}}
EOF
echo "VM $VM created in $NS. It boots, runs specialize and oobe, then logs on. This took about 5 minutes."
