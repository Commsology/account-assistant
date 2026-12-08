# Test questions — VPC network troubleshooting

> Adapted from `IAAS-Solutions/skills-vpc-net` (ibm-vpc-net-ops-skill/EXAMPLE-QUESTIONS.md). Use these as test prompts: ask each one and check the answer follows the steps in `SKILL.md` and the files in this folder. Questions about firewall design go beyond this skill; note the gap, do not invent an answer.

---

## Connectivity Failures

1. **I have a hub-and-spoke topology with the firewall in the hub VPC. Spoke VPC A can't
   reach spoke VPC B even though both are connected to the same Transit Gateway. I expect
   east-west traffic to go through the firewall in the hub — where do I start tracing?**

2. **I have a hub-and-spoke setup where east-west between spokes is supposed to bypass
   the firewall and go directly through the Transit Gateway. Spoke A can reach spoke B,
   but spoke B can't reach spoke A. Could this be an asymmetric ACL issue or a prefix
   filter problem on the TGW?**

3. **I have Power VS workspaces connected to a dedicated Transit Gateway along with my
   hub VPC. The Power VS instances can't reach subnets in the spoke VPCs. The TGW
   connections all show attached — what else do I need to check?**

4. **I have a hub-and-spoke topology with Direct Link connected to the hub Transit
   Gateway for on-premises connectivity. On-premises BGP was working and now it's down.
   How do I check Direct Link BGP status and verify which prefixes are being advertised?**

5. **I'm using a VPN gateway in my hub VPC for on-premises connectivity. The tunnel
   dropped after the customer side changed their appliance IP. How do I check tunnel
   status and fix the peer address?**

6. **I have Power VS instances that need internet access. The design routes them through
   a firewall in my hub VPC and then out via a Public Gateway — a mandatory two-stage
   path. The Power VS instances can't reach the internet. How do I trace where the path
   is breaking?**

7. **I have a firewall in the hub VPC and a separate firewall in each spoke VPC. Traffic
   from spoke A can't reach spoke B. The expected path is spoke-A firewall → hub firewall
   → spoke-B firewall. How do I trace all three inspection hops?**

8. **I have two Power VS workspaces that need to talk to each other. They're both
   connected to the same Transit Gateway but can't reach each other. Do I need a transit
   VPC or should the TGW handle this directly?**

---

## Routing Problems

1. **I have a single VPC with a firewall deployed inside it. I added a custom default
   route pointing to the firewall IP on my workload subnets. Now VMs in the same subnet
   can't reach each other. What did the custom route break and how do I fix it?**

2. **I have a hub-and-spoke design where all spoke traffic — including east-west between
   spokes — should go through the firewall in the hub. After adding custom
   `0.0.0.0/0 → firewall-IP` routes to the spoke subnets, VMs in the spokes lost
   internet access. How do I trace where the default route is going wrong?**

3. **I have a multi-zone hub-and-spoke with a firewall instance in each availability
   zone. Traffic from zone-1 spoke subnets appears to be hitting the zone-2 firewall. I
   suspect the ingress routing table zone routes are pointing to the wrong zone's firewall
   IP. How do I verify the zone assignments?**

4. **I have an active/active firewall cluster behind a route-mode NLB in my hub VPC.
   We're seeing intermittent TCP connection failures — some flows establish, some drop
   after a few packets. Could this be ECMP asymmetric routing and how do I confirm?**

5. **I have a hub-and-spoke design where east-west between spokes is supposed to bypass
   the firewall and go directly via the Transit Gateway. But it looks like spoke-to-spoke
   traffic is also being sent to the hub firewall. I think a broad custom route in a
   spoke subnet is overriding the TGW system route — how do I check?**

6. **On-premises hosts connected via Direct Link can reach some subnets in a spoke VPC
   but not others, even though they're all in the same VPC. The hub ingress routing table
   has `route_direct_link_ingress=true`. Could this be a per-subnet ACL or a missing
   ingress routing table route for those subnets?**

---

## Security Blocking

1. **I have multiple VPCs with only ACLs and security groups — no firewall in the traffic
   path. Two VMs in different subnets can't communicate. Routing looks fine. How do I
   check all four ACL directions and the security group rules end to end?**

2. **I have a hub-and-spoke setup with a centralized firewall. A new workload in spoke B
   can't be reached from spoke A even though the firewall policy allows it. The routing
   path through the hub firewall looks correct. Could this be the spoke subnet ACLs or
   the security group on the new instance?**

3. **I added a new spoke VPC to my hub-and-spoke topology. The spoke is connected to the
   Transit Gateway and the firewall policy is open for testing, but on-premises hosts
   still can't reach the new spoke. I suspect a TGW prefix filter is blocking the new
   spoke's CIDR — how do I check?**

---

## Design Support — Ops Feeding Design

1. **We're planning to add a new spoke VPC to our existing hub-and-spoke topology.
   Before connecting it, can you snapshot the current topology and check whether the new
   CIDR overlaps with any existing Transit Gateway connection or prefix filter?**

2. **We want to upgrade our hub firewall from active/passive to active/active using a
   route-mode NLB. Can you collect the current ingress routing table and spoke egress
   routes so we know exactly which next-hop IPs need to change to the NLB virtual IP?**

3. **We're evaluating whether our current hub-and-spoke design — where east-west between
   spokes bypasses the firewall — needs to be changed so that all spoke-to-spoke traffic
   is also inspected. Can you collect the topology and show which spoke-to-spoke flows
   currently bypass the firewall?**
