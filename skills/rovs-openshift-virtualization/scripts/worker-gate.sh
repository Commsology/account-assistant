#!/usr/bin/env bash
# Read-only go/no-go checks for updating a ROVS cluster, one bare metal worker at a time.
#
#   worker-gate.sh cluster        before you start, after the master update, and when you finish
#   worker-gate.sh pre     NODE   before you cordon and drain NODE
#   worker-gate.sh drained NODE   before you run `ibmcloud ks worker reload`
#   worker-gate.sh post    NODE   after the reload, before you touch the next worker
#
# Exit 0 = GO, 1 = NO-GO (each reason printed), 2 = usage error or state unreadable.
# It changes nothing. The cluster name comes from the first field of the oc context;
# set CLUSTER to override it. DR_MAX_SYNC_AGE_MIN (default 20) is the oldest Regional DR
# sync that still counts as replicating.
set -uo pipefail

usage() { echo "usage: worker-gate.sh cluster | pre|drained|post NODE" >&2; exit 2; }
phase=${1:-}
case "$phase" in
  cluster) [ $# -eq 1 ] || usage; node="" ;;
  pre|drained|post) [ $# -eq 2 ] || usage; node=$2 ;;
  *) usage ;;
esac

read_or_die() {  # var name command...  -> sets var to the JSON, or exits 2
  # Not called as $(...): an exit there would leave only the subshell, and empty
  # state would then read as "nothing wrong".
  local var=$1 name=$2 out; shift 2
  if ! out=$("$@" 2>&1); then echo "CANNOT READ $name: $out" >&2; exit 2; fi
  printf -v "$var" '%s' "$out"
}
read_optional() {  # as read_or_die, but a resource type the cluster lacks reads as no items
  local var=$1 name=$2 out; shift 2
  if ! out=$("$@" 2>&1); then
    case "$out" in *"doesn't have a resource type"*) out='{"items":[]}' ;;
      *) echo "CANNOT READ $name: $out" >&2; exit 2 ;; esac
  fi
  printf -v "$var" '%s' "$out"
}

cluster=${CLUSTER:-$(oc config current-context | cut -d/ -f1)}
now=${NOW:-$(date -u +%s)}
read_or_die nodes nodes oc get nodes -o json
read_or_die vmis vmi oc get vmi -A -o json
read_or_die vmims vmim oc get vmim -A -o json

if [ -n "$node" ]; then
  jq -e --arg n "$node" 'any(.items[]; .metadata.name == $n)' <<<"$nodes" >/dev/null ||
    { echo "CANNOT READ node $node: not in 'oc get nodes'" >&2; exit 2; }
fi

nogo=0
pass() { echo "PASS: $*"; }
bad()  { echo "FAIL: $*"; nogo=1; }
# shellcheck disable=SC2048,SC2086  # the word splitting is the point
list() { echo $*; }  # one line, space separated

node_field() { jq -r --arg n "$node" ".items[] | select(.metadata.name == \$n) | $1" <<<"$nodes"; }
cond() { echo "[.status.conditions[]? | select(.type == \"$1\")][0].status"; }
NOTRUNNING='((.status.phase as $p | ["Running","Succeeded"] | index($p)) | not) or
            (.status.phase == "Running" and any(.status.containerStatuses[]?; .state.waiting != null))'

check_master() {
  local c a s
  read_or_die c cluster ibmcloud ks cluster get -c "$cluster" --output json
  s=$(jq -r '"\(.state) \(.lifecycle.masterState) \(.lifecycle.masterStatus) \(.lifecycle.masterHealth)"' <<<"$c")
  [ "$s" = "normal deployed Ready normal" ] && pass "master is deployed, Ready and normal" ||
    bad "master is not settled (state, master state, status, health): $s"
  read_or_die a addons ibmcloud ks cluster addon ls -c "$cluster" --output json
  s=$(jq -r '.[] | select(.healthState != "normal") | "\(.name) (\(.healthState))"' <<<"$a")
  [ -z "$s" ] && pass "every add-on is normal" || bad "add-ons not normal: $(list $s)"
}

check_platform() {  # cluster operators and OpenShift Virtualization
  local co hco s
  read_or_die co clusteroperators oc get clusteroperators -o json
  s=$(jq -r ".items[] | select($(cond Available) != \"True\" or $(cond Degraded) == \"True\") | .metadata.name" <<<"$co")
  [ -z "$s" ] && pass "every cluster operator is Available and not Degraded" ||
    bad "cluster operators not Available or Degraded: $(list $s)"
  read_or_die hco hyperconverged oc get hyperconverged -n openshift-cnv -o json
  s=$(jq -r ".items[0] | \"\($(cond Available)) \($(cond Degraded))\"" <<<"$hco")
  [ "$s" = "True False" ] && pass "OpenShift Virtualization (HyperConverged) is Available and not Degraded" ||
    bad "OpenShift Virtualization (HyperConverged) Available/Degraded is $s"
}

check_odf() {
  local s sc pods health up in total dirty q mons
  read_or_die s ceph oc -n openshift-storage exec deploy/rook-ceph-tools -- ceph status -f json
  health=$(jq -r '.health.status' <<<"$s")
  read -r up in total < <(jq -r '.osdmap | "\(.num_up_osds) \(.num_in_osds) \(.num_osds)"' <<<"$s")
  read -r q mons < <(jq -r '"\(.quorum_names | length) \(.monmap.num_mons)"' <<<"$s")
  dirty=$(jq -r '[.pgmap.pgs_by_state[] | select(.state_name != "active+clean") | "\(.count) \(.state_name)"] | join(", ")' <<<"$s")
  [ "$health" = HEALTH_OK ] && pass "Ceph is HEALTH_OK" || bad "Ceph is $health"
  [ "$up" = "$total" ] && [ "$in" = "$total" ] && pass "all $total OSDs up and in" ||
    bad "OSDs: $up of $total up, $in of $total in"
  [ "$q" = "$mons" ] && pass "all $mons Ceph monitors in quorum" || bad "Ceph monitors: $q of $mons in quorum"
  [ -z "$dirty" ] && pass "all placement groups active+clean" || bad "placement groups not clean: $dirty"
  read_or_die sc storagecluster oc get storagecluster -n openshift-storage -o json
  s=$(jq -r '.items[] | select(.status.phase != "Ready") | "\(.metadata.name) (\(.status.phase))"' <<<"$sc")
  [ -z "$s" ] && pass "ODF storage cluster is Ready" || bad "ODF storage cluster not Ready: $(list $s)"
  read_or_die pods odf-pods oc get pods -n openshift-storage -o json
  s=$(jq -r ".items[] | select($NOTRUNNING) | .metadata.name" <<<"$pods")
  [ -z "$s" ] && pass "every ODF pod is running" || bad "ODF pods not running: $(list $s)"
}

check_dr() {  # Regional DR: the sync time and the tunnel, never the Protected flag
  local vrg vgr s active  # gws stays global: pre reads it to spot the gateway node
  read_optional vrg vrg oc get vrg -A -o json
  if [ "$(jq '.items | length' <<<"$vrg")" = 0 ]; then pass "no Regional DR on this cluster"; return; fi
  read_optional vgr volumegroupreplication oc get volumegroupreplication -A -o json
  [ "$(jq '.items | length' <<<"$vgr")" = 0 ] && bad "Regional DR is set up but no VolumeGroupReplication exists"
  s=$(jq -r ".items[] | select($(cond Replicating) != \"True\" or $(cond Degraded) == \"True\")
             | \"\(.metadata.namespace)/\(.metadata.name)\"" <<<"$vgr")
  [ -z "$s" ] || bad "replication not Replicating, or Degraded: $(list $s)"
  local max=${DR_MAX_SYNC_AGE_MIN:-20}
  while read -r id age; do
    [ -z "$id" ] && continue
    [ "$age" -le "$max" ] && pass "$id replicating, last sync $age min ago" ||
      bad "$id last sync $age min ago, more than $max min"
  done < <(jq -r --argjson now "$now" '.items[] | select(.status.state == "Primary") |
            "\(.metadata.namespace)/\(.metadata.name) \((($now - (.status.lastSyncTime // "1970-01-01T00:00:00Z" | sub("\\.[0-9]+"; "") | fromdateiso8601)) / 60) | floor)"' <<<"$vgr")
  read_optional gws gateways oc get gateways.submariner.io -n submariner-operator -o json
  active=$(jq -r '[.items[] | select(.status.haStatus == "active")] | length' <<<"$gws")
  s=$(jq -r '.items[] | select(.status.haStatus == "active") | .status.connections[]? | select(.status != "connected") | .status' <<<"$gws")
  if [ "$active" != 1 ]; then bad "Submariner: $active active gateways, wanted 1"
  elif [ "$(jq '[.items[] | select(.status.haStatus == "active") | .status.connections[]?] | length' <<<"$gws")" = 0 ]; then
    bad "Submariner active gateway has no connection to the other site"
  elif [ -n "$s" ]; then bad "Submariner tunnel to the other site is $(list $s)"
  else pass "Submariner tunnel to the other site is connected"; fi
}

check_migrations() {  # none running, none held for deletion by a finalizer
  local busy
  busy=$(jq -r '.items[] | select(.metadata.deletionTimestamp != null or
           ((.status.phase // "") as $p | ["Succeeded","Failed"] | index($p) | not))
         | "\(.metadata.namespace)/\(.metadata.name) (\(.status.phase // "no phase")\(if .metadata.deletionTimestamp then ", held by finalizer" else "" end))"' <<<"$vmims")
  [ -z "$busy" ] && pass "no live migration in flight or stuck" || bad "migrations in flight or stuck: $(list $busy)"
}

check_vms_movable() {  # $1 = node, or empty for every VM in the cluster
  local where=${1:-the cluster} kv default s
  read_or_die kv kubevirt oc get kubevirt -n openshift-cnv -o json
  default=$(jq -r '.items[0].spec.configuration.evictionStrategy // "None"' <<<"$kv")
  local sel='.items[] | select($n == "" or .status.nodeName == $n)'
  s=$(jq -r --arg n "${1:-}" "$sel | select($(cond LiveMigratable) != \"True\") | \"\(.metadata.namespace)/\(.metadata.name)\"" <<<"$vmis")
  [ -z "$s" ] && pass "every VM on $where can live-migrate" ||
    bad "VMs on $where that cannot live-migrate (a drain stalls or stops them): $(list $s)"
  s=$(jq -r --arg n "${1:-}" --arg d "$default" "$sel | select((.spec.evictionStrategy // \$d) == \"None\") | \"\(.metadata.namespace)/\(.metadata.name)\"" <<<"$vmis")
  [ -z "$s" ] && pass "no VM on $where has eviction strategy None" ||
    bad "VMs on $where with eviction strategy None (a drain shuts them down): $(list $s)"
}

check_vm_states() {
  local vms s
  read_or_die vms vm oc get vm -A -o json
  s=$(jq -r '.items[] | select((.status.printableStatus as $p | ["Running","Stopped"] | index($p)) | not)
             | "\(.metadata.namespace)/\(.metadata.name) (\(.status.printableStatus))"' <<<"$vms")
  [ -z "$s" ] && pass "every VM is Running or Stopped" || bad "VMs in another state: $(list $s)"
}

check_nodes() {  # every node other than $1 Ready and schedulable
  local s
  s=$(jq -r --arg n "${1:-}" ".items[] | select(.metadata.name != \$n) |
         select((.spec.unschedulable // false) or $(cond Ready) != \"True\") | .metadata.name" <<<"$nodes")
  [ -z "$s" ] && pass "every ${1:+other }node is Ready and schedulable" || bad "nodes NotReady or cordoned: $(list $s)"
}

check_workers() {
  local w s
  read_or_die w workers ibmcloud ks worker ls -c "$cluster" --output json
  s=$(jq -r '.[] | select(.lifecycle.actualState != "deployed") | "\(.id) (\(.lifecycle.actualState))"' <<<"$w")
  [ -z "$s" ] && pass "every worker is deployed, none mid-operation" || bad "workers not deployed: $(list $s)"
}

check_capacity() {  # memory: can the other schedulable nodes take this node's VMs?
  local all r
  read_or_die all pods oc get pods -A -o json
  r=$(jq -r --arg n "$node" --argjson nodes "$nodes" '
    def mem: if . == null then 0 else
      (capture("^(?<v>[0-9.]+)(?<u>[A-Za-z]*)$") |
       (.v | tonumber) * ({"":1,"m":0.001,"k":1e3,"K":1e3,"M":1e6,"G":1e9,"T":1e12,
                          "Ki":1024,"Mi":1048576,"Gi":1073741824,"Ti":1099511627776}[.u] // 1)) end;
    def req: [.spec.containers[]?.resources.requests.memory | mem] | add // 0;
    [.items[] | select((.status.phase as $p | ["Succeeded","Failed"] | index($p)) | not)] as $live |
    ([$live[] | select(.spec.nodeName == $n and .metadata.labels["kubevirt.io"] == "virt-launcher") | req]) as $vms |
    [$nodes.items[] | select(.metadata.name != $n and (.spec.unschedulable // false | not)) | .metadata.name as $m |
      (.status.allocatable.memory | mem) - ([$live[] | select(.spec.nodeName == $m) | req] | add // 0)] as $free |
    def gi: . / 1073741824 | floor;
    "\($vms | add // 0 | gi) \($vms | max // 0 | gi) \($free | add // 0 | gi) \($free | max // 0 | gi)"' <<<"$all")
  local need big free most
  read -r need big free most <<<"$r"
  if [ "$need" -gt "$free" ]; then bad "memory: VMs on $node request ${need} GiB, the other nodes have ${free} GiB free"
  elif [ "$big" -gt "$most" ]; then bad "memory: the largest VM on $node requests ${big} GiB, no other node has more than ${most} GiB free"
  else pass "memory: VMs on $node request ${need} GiB, the other nodes have ${free} GiB free"; fi
}

case "$phase" in
cluster)
  check_master
  check_platform
  check_nodes
  check_workers
  check_odf
  check_dr
  check_migrations
  check_vm_states
  check_vms_movable
  ;;
pre)
  check_platform
  check_odf
  check_dr
  check_nodes "$node"
  check_workers
  check_migrations
  check_vms_movable "$node"
  check_capacity
  [ "$(jq -r --arg n "$node" '[.items[]? | select(.metadata.name == $n and .status.haStatus == "active")] | length' <<<"${gws:-"{}"}")" = 1 ] &&
    echo "NOTE: $node is the active Submariner gateway. Reload it last. A reload of the active gateway is not measured, and the one reload that stuck for five hours was on it."
  ;;
drained)
  [ "$(node_field '.spec.unschedulable // false')" = true ] && pass "$node is cordoned" ||
    bad "$node is not cordoned; cordon and drain it first"
  left=$(jq -r --arg n "$node" '.items[] | select(.status.nodeName == $n) | "\(.metadata.namespace)/\(.metadata.name)"' <<<"$vmis")
  [ -z "$left" ] && pass "no VM left on $node" || bad "VMs still on $node: $(list $left)"
  check_migrations
  ;;
post)
  read_or_die workers workers ibmcloud ks worker ls -c "$cluster" --output json
  wid=$(node_field '.metadata.labels["ibm-cloud.kubernetes.io/worker-id"]')
  state=$(jq -r --arg w "$wid" '.[] | select(.id == $w) | "\(.lifecycle.actualState) \(.health.message)"' <<<"$workers")
  [ "$state" = "deployed Ready" ] && pass "worker $wid is deployed and Ready" || bad "worker $wid is $state"
  read -r actual target < <(jq -r --arg w "$wid" '.[] | select(.id == $w) | "\(.kubeVersion.actual // "") \(.kubeVersion.target // "")"' <<<"$workers")
  [ -z "$target" ] || [ "$actual" = "$target" ] && pass "worker $wid is on ${actual:-its version}" ||
    bad "worker $wid is on $actual, not its target $target"
  [ "$(node_field "$(cond Ready)")" = True ] && pass "node $node is Ready" || bad "node $node is not Ready"
  read_or_die pods pods oc get pods -A --field-selector "spec.nodeName=$node" -o json
  notup=$(jq -r ".items[] | select($NOTRUNNING) | \"\(.metadata.namespace)/\(.metadata.name)\"" <<<"$pods")
  [ -z "$notup" ] && pass "every pod on $node is running" || bad "pods on $node not running: $(list $notup)"
  check_platform
  check_odf
  check_dr
  check_migrations
  check_vm_states
  [ "$(node_field '.spec.unschedulable // false')" = true ] &&
    echo "NOTE: $node is still cordoned. Run 'oc adm uncordon $node' once you accept it."
  ;;
esac

[ $nogo = 0 ] && { echo "GO"; exit 0; }
echo "NO-GO"; exit 1
