# OVN-Kubernetes and VPC networking on ROVS

Measured on live 4.21 ROVS clusters. This is the area where the published
documentation is most often wrong, including Red Hat's own API reference.

---

## Decide primary vs secondary before you build anything

This one choice determines what you can do later, and it cannot be undone
cheaply — the namespace label that makes a network primary is **immutable**, so
you cannot convert a namespace full of secondary-network VMs.

| | Primary UDN/CUDN (Layer 2 or Layer 3) | Secondary CUDN (Layer 2 or localnet) |
|---|---|---|
| Is the pod's primary network | Yes — it **is** the primary interface | No, it is an extra interface |
| `NetworkPolicy` applies | **Yes** | **No — nothing applies. Measured inert.** |
| MTV Preserve static IPs | **Layer 2 primary only** | **No** |
| `EgressIP` | See below — assume no | Assume no |

**If your migration depends on VMs keeping their addresses, you must choose a
Layer 2 primary network before you build the network**, not at migration time.

### ⚠️ `role: Primary` on a Layer 2 CUDN is valid

Red Hat's `ClusterUserDefinedNetwork` API reference says of
`.spec.network.layer2.role`: *"Allowed value is `Secondary`."* **That is a
documentation defect.** The shipped CRD is
`+kubebuilder:validation:Enum=Primary;Secondary`, and Red Hat's own Multiple
networks guide and IBM's Layer 2 primary UDN page both use `role: Primary`.

**Do not "correct" a working `role: Primary` to `Secondary`.**

---

## Network policy: the fact to design around

- A `NetworkPolicy` polices the pod's **primary** network — the default pod
  network, or a **primary** UDN, because there the UDN *is* the primary network.
- A `NetworkPolicy` **does not police a secondary CUDN interface at all**.
  Neither Layer 2 nor localnet. Measured: a policy demonstrably in force in the
  namespace, with zero effect on the same VM's secondary interface.
- **`MultiNetworkPolicy` is off by default on ROVS.** `useMultiNetworkPolicy` is
  `false` and the CRD does not exist until you turn it on. When on, it blocks a
  Layer 2 secondary interface (measured with VMs); IBM's support
  position with it on is not known. `example-prod-eude` has had it on since
  15 Oct 2026 (who turned it on is not recorded): check
  `oc get network.operator cluster -o jsonpath='{.spec.useMultiNetworkPolicy}'`.

**So on a cluster as delivered there is no in-cluster enforcement point for a
secondary CUDN interface.** The only mechanism that is both enforced and
supported is to **make the network primary**.

`AdminNetworkPolicy` and `BaselineAdminNetworkPolicy` **do not police a secondary
interface either** (measured 19 Oct 2026, two VMs on example-prod-eude: each
blocked the primary path and left the Layer 2 secondary path open).

**Security groups are not a tenant boundary on ROVS.** Do not use scheduling as
a security control either. Measured 19 Oct 2026 on example-prod-eude:
a VM whose pinned localnet VNI had a security group with no inbound rule was still
reached by ping and HTTP from a VM on the same worker. The same requests from a VM
on another worker were blocked until an allow rule was added. Localnet VMs get
their VNI address from VPC DHCP (with a second default route, metric 101). Do not
set the interface unmanaged, or the address is dropped later.

**A localnet VM can keep its own MAC if it uses a static address** (example-prod-eude,
19 Oct 2026). With a MAC that is not its VNI's, a VM using the VNI's
reserved IP set statically worked both ways across workers. It also survived a live
migration (0.8 s lost) and a restart. With its own MAC and DHCP it got no address.
Other machines' ARP tables show the VNI's MAC, not the guest's.

**ODF Regional DR keeps the pinned MAC; the DR VNI's MAC differs** (prod -> example-dr-eude,
19 Oct 2026). After failover a DHCP VM got no address. A VM with its own
MAC and a static address worked unchanged, on a DR VNI holding the same IP in a
same-range DR subnet. Protect a VM only after it has settled and synced: protected
3 min after first boot, the replica lacked first-boot files (no static IP, sshd failed).

Other measured details:
- The resource name is `multi-networkpolicies`, **with a hyphen**.
- Toggling `useMultiNetworkPolicy` **restarts the CNI on every node**.
- DNS egress is port **5353**, not 53. Getting this wrong is the classic failure.
- `protocol` must be **uppercase**, whatever `oc explain` prints.
- A `0.0.0.0/0` deny rule **blocks the Kubernetes API too**. Cluster traffic to
  the ROKS API server leaves on **TCP 2040**; an add-on-managed
  `AdminNetworkPolicy` allows it.
- `app=ovnkube-master` is dead and returns nothing.

---

## MTU: leave it alone

IBM fixes the ROVS MTU at **8900 (OVN) / 9000 (node)** and states it **must not
be changed**, at the cluster level or inside a guest.

**Do not set a guest MTU of 1400.** That advice comes from standard-MTU clusters
and cripples throughput here for no reason. The CNI sets the guest interface
correctly; leave it at the default. The Geneve overhead is absorbed by the
jumbo-frame underlay, so overlay networks here do not carry the usual throughput
penalty.

Both figures are checkable without `oc debug node` — the OVN value from the
cluster network operator, the node value from the `NodeNetworkState` that
NMState publishes per worker.

---

## Layer 2 overlay

**Stretched across zones does not mean migratable across zones.** The overlay
reaches every zone, but **ROVS live migration is same-zone only**. A VM can talk
to a VM in another zone; it cannot be moved there without a shutdown. IBM also
recommends single-zone for virtualisation workloads, because cross-zone storage
replication hurts VM performance.

⚠️ **A hand-rolled router pod does not forward between two Layer 2 secondary
segments.** Measured: every individual leg worked at ~20 Gbit/s — client to
router, router to server — but traffic forwarded *through* the router never
arrived. Five hypotheses were tried and excluded (boot order, `ip_forward`,
routes, NAT, `rp_filter`). **Unexplained.** Do not design around a router pod on
a Layer 2 secondary network without testing it first.

`oc get` shows **no `TOPOLOGY` or `STATUS` column** for these objects. Do not
wait for one.

### Layer 2 primary + BGP to an external router: replies can return through any worker

Measured on example-prod-eude (ROVS 4.21.35, 3 bare-metal workers, eu-de),
2 Nov 2026, with a FortiGate HA pair peering eBGP from the worker subnet:

- **A Layer 2 primary UDN is advertised from every worker**, so the router holds
  one ECMP next hop per worker for each /24 (OVN-K docs: "the network subnet for
  layer 2 topologies"; Layer 3 advertises per-node subnets instead). A reply to a
  connection a VM started can come back through a worker that did not send the
  request.
- ⚠️ **That reply is dropped by the cluster's VPC security group, not by OVN.**
  The stateful allow did not cover a reply that re-entered through a different
  worker. The `kube-<cluster id>` group's ICMP rule allows **type 8 only**, so
  echo replies died. Controlled test, router forced through a worker without the
  VMs: ping 0/10 without an inbound ICMP rule from the UDN range, 10/10 with it;
  curl 0/10 without an inbound TCP rule, 10/10 with it. With both rules and plain
  ECMP: 20/20 each.
- **Fix:** inbound rules on `kube-<cluster id>` for every source a VM reaches
  through the router (at least the UDN range itself for inter-UDN traffic).
  Check: `ibmcloud is security-group kube-<id> --output json | jq '.rules[] | select(.direction=="inbound")'`.
- OVN-K source review found **no** OVN rule that drops this; `advertised-udn-isolation-mode: loose`
  only removes one stateless drop ACL.
- For inter-UDN traffic to reach the router at all, the router must re-advertise
  the UDN routes with **next-hop-self**; otherwise each worker's VRF routes the
  other UDN to a peer worker directly.
- **Turning route advertisement on and off** (network operator patch and its
  JSON-patch revert) restarted `ovnkube-node` for about 2 min each time; TCP
  connects every 0.2 s to running VMs saw no failure. Remove the fields on revert;
  do not set `Disabled`.
- Not tested: VMs on different workers.

---

## Localnet and VPC

- Bridge and mapping names on a 4.21 ROVS cluster were `br-eth1` and
  `vpc-vlans` — **read them off your own cluster** rather than copying.
- **A mismatched VLAN can still look like it works.** VPC DHCP may answer even
  when the VLAN IDs do not line up, so a VM holding an IP address is **not**
  proof the path is right. **Test with traffic, not with `ip addr`.**
- One bridge per interface.
- A `Degraded` NMState instance does not by itself mean localnet is broken.
- `--allow-ip-spoofing` must be set **at VNI creation** on a floating
  attachment; it cannot be added afterwards.
- Some NNCP examples in circulation **must not be applied on a ROVS cluster**.

---

## EgressIP

**Nothing in the tested topologies gets a working `EgressIP`, and the sources
disagree about why.** Upstream OVN-Kubernetes marks it **not supported** on both
Layer 2 and localnet. OpenShift 4.21's support matrix is more permissive and
reads as primary-versus-secondary rather than by topology.

Take "not supported on Layer 2 or localnet" as the operating assumption, and
test before planning around it. If you do use one, **bind the address to the
egress node's VNI**.

`EgressFirewall` is also measured **inert** against a secondary CUDN interface.
Prefer CIDRs over DNS names for anything you depend on.
