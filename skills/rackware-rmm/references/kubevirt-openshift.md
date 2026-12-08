# RackWare against OpenShift Virtualization

Measured on RMM `7.7.4.19`, OpenShift Virtualization `4.21.17`, OpenShift `4.21.27`, on
IBM Cloud. Some of this is IBM-specific and flagged where it is.

**OpenShift is a supported autoprovision target** — RMM v7.7 Planning guide, section
6.1.1, lists it alongside AWS, Azure, GCP and the rest. What follows is what that looks
like in practice.

## Where the RMM has to live

**For targets RackWare creates: inside the cluster, with a pod-network card.** RackWare
writes the recovered machine's disk over SSH to a rescue environment it boots *inside*
the cluster, and that machine's only address is a pod address. An RMM outside cannot
reach it. Without the card the failover reports progress for 25 to 30 minutes and then
gives up, with no error.

**For targets you build: no pod-network card needed.** A full failover ran with it
switched off. The RMM only ever talks to the address you gave the target.

**With two cards, the RMM needs explicit routes for the cluster's pod and service
ranges.** DHCP on the second network supplies a default route with a better metric and
quietly steals cluster traffic, which breaks recoveries in a way that looks like
something else entirely. Read the ranges from the cluster rather than copying them:

```sh
oc get network.config cluster -o jsonpath='{.spec.clusterNetwork[0].cidr} {.spec.serviceNetwork[0]}'
```

Set them on the NetworkManager **connection profile**, not in
`/etc/sysconfig/network-scripts/route-*` — a file there is ignored when NetworkManager
owns the device, and the routes vanish the first time the card is cycled.

## Giving a recovered machine a reachable address

Four options, and the usual assumption about which is cheapest is wrong.

| Option | Per-machine cost | Reachable from outside |
|---|---|---|
| Pod network only | none | **No** |
| **Localnet** on a real subnet | **one virtual network interface per machine** | Yes, directly |
| Secondary layer-2 behind a router pod | one interface, ever | Through the router |
| **Primary user-defined network** + one static route | **none** | Yes, through a worker node |

**A plain secondary layer-2 network has no path out of the cluster at all** — it is
east-west only. Addressing is not the obstacle; egress is. A machine recovered onto one
serves nobody.

**The primary user-defined network option is the cheapest and least known.** It needs
three things, and the middle one is not obvious:

1. A primary layer-2 network with subnets and persistent IPAM.
2. **A `RouteAdvertisements` object selecting it.** This does two jobs — announces the
   route over BGP **and** programs the nodes to accept traffic for that network. Only the
   announcement needs a BGP peer, so **it works with BGP completely dead**. Without the
   object the machine is unreachable from everywhere, including its own node.
3. A static route in the cloud fabric pointing the subnet at a worker node.

The static route names **one** node, and that is fine: the machine stays reachable after
live-migrating to a different node, because the next-hop node forwards over the overlay.
Measured at zero packets lost across a migration.

## Network bindings

How a machine's card joins the network its pod is on. **The split is NAT versus no NAT,
not ingress versus no ingress** — a machine behind NAT can be reached perfectly well.

| Binding | The guest gets | Use for |
|---|---|---|
| `masquerade` | a private address; the pod holds the real one | the pod network |
| `bridge` | the network's address; you pin the MAC | secondary networks |
| `l2bridge` | the network's address, at layer 2 | **primary user-defined networks** |

**For a recovered machine, prefer a binding with no NAT.** With `masquerade` the guest
never sees its own address, which breaks anything that binds a licence or a certificate
to one, confuses clustering software, and makes RackWare's own record of the machine
disagree with what the machine believes.

## Things that will cost you an hour

**`oc delete vmi` does not restart a RackWare-created machine.** They are created with
`runStrategy: RerunOnFailure`, so a clean stop is not a failure and the machine stays
off. Use `virtctl restart`.

**A disk copy cannot be smaller than its source.** A 30 GB image into a 20 GB disk sits
at `Pending` forever. `oc get dv` says nothing useful; the reason is only in
`oc describe dv` as `CloneValidationFailed`.

**Reference a network by its plain name in a VM spec**, not `namespace/name`. A
namespace-qualified multus name is refused by Multus namespace isolation and the launcher
pod sits at `Init:0/1` with the reason buried in pod events.

**A card is renamed when it becomes the only one.** `eth1` becomes `eth0`, so anything
inside the guest naming an interface breaks.

**Never pin a MAC inside the guest.** `match: macaddress` in cloud-init writes `HWADDR=`,
which breaks the machine if the card ever moves. Bind by device name.

**OpenShift cannot report a localnet machine's address.** Address management is off, so
it knows only the MAC. Health checks must ask the machine or ask the cloud.

## Seeing inside a machine when it will not talk

`virtctl console` shows nothing for Windows — it does not write to the serial port. On
macOS `virtctl vnc` fails outright with `no supported VNC app found for darwin`.

`virtctl vnc --proxy-only` opens a plain, already-authenticated port that a small RFB
client can read. Two things to know before writing one:

- **The first screenshot is usually black**, because the guest has blanked the display. A
  blank screen looks exactly like a broken one. Send a key first.
- **Absolute mouse coordinates do nothing** unless the machine has a tablet device — a
  KubeVirt machine has a relative PS/2 mouse by default, so buttons highlight and never
  fire. Drive it with the keyboard, or add `inputs: - type: tablet`.
- **QEMU adds shift for uppercase letters but not for punctuation.** `*` arrives as `8`
  and `|` as `\`. This silently changed an administrator password once, because its `!`
  arrived as `1`.

## IBM Cloud specifics

**The virtual network interface's MAC does not exist until the interface is attached** to
the cluster. `virtual-network-interface-create` returns JSON with no `mac_address` field.
Read it back after the attach.

**Attach with `--cluster-id`, not `--worker`.** With `--worker` the interface is pinned to
one node and the machine has no network anywhere else — and it looks healthy in every
listing.

**The worker nodes' security group allows inbound ICMP from anywhere but other protocols
only from `10.0.0.0/8` and `172.16.0.0/12`.** A management network outside those ranges
can **ping a machine and open no connection to it**. That signature — ping works, every
TCP connection hangs — looks exactly like a broken network and is not.

**The CDI upload proxy's published certificate authorities do not sign the certificate it
presents**, at least on IBM Cloud ROKS. The cluster returns a bundle via
`CDIConfig.status.uploadProxyCA` that does not include the authority behind the proxy's
own certificate, so any documented-path image upload fails verification. **On an
unmodified RMM that blocks every pattern where RackWare creates the target.** It cannot be
fixed on the cluster: a corrected bundle is reverted in under a second.

**It can be worked around on the RMM.** On `7.7.4.19`, changing `verify=certfile.name` to
`verify=True` at line 287 of
`/opt/rackware/utils/provisioning/openshift/openshift_utils/api.py` makes the upload check
against the RMM's own authority store, with checking still on. The change is lost on
upgrade, so check that line before every failover that creates a target. With it in place,
the upload succeeded on two IBM Cloud clusters. **A successful upload therefore says nothing
about the cluster until you know whether the RMM carries this change.**

Check the cluster early:

```sh
oc get cdiconfig config -o jsonpath='{.status.uploadProxyCA}' > /tmp/ca.crt
H=$(oc get cdiconfig config -o jsonpath='{.status.uploadProxyURL}')
echo | openssl s_client -connect $H:443 -servername $H 2>/dev/null \
  | openssl x509 -noout -subject -issuer
```

If the issuer is not in `/tmp/ca.crt`, autoprovisioning needs the RMM change above. Without
it, plan around pre-built targets rather than debugging RackWare.

**Even with the change, Pilot Light on ROVS is not simple.** A machine RackWare creates is
always put on the pod network, whatever network you name. So the RMM must run inside the DR
cluster, and the machine needs its network card swapped after recovery. An RMM outside the
cluster gives up after 25 minutes with `Failed to find reachable IP addresses for new VM.`
