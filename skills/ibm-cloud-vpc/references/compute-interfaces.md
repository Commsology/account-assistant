# Compute and interfaces

Traps in virtual servers, virtual network interfaces (VNIs), IP spoofing and bare metal. Labels: **tested** (run in a lab, dated), **cited** (IBM page or CLI help), **reported** (not re-tested).

## Network interface style

### C1. The interface style is fixed when the server is created. [cited]
- Looks right: add a VNI-style attachment to a server that has legacy interfaces.
- Actually: a server cannot mix legacy network interfaces and network attachments. The style cannot change after create. A template with attachments cannot create legacy servers. `docs:vpc?topic=vpc-vni-faq`, `vpc-vni-api-introduction`.
- Do: for new builds use VNIs (`--pnac-*` flags, `--network-attachments`, commands `instance-network-attachment-*`, `virtual-network-interface-*`). IBM says new features come only to VNIs. In Terraform use `primary_network_attachment`, not `primary_network_interface`. Mixing the inline `network_interfaces` block with the standalone resource overwrites it.
- The CLI help for `--primary-network-interface` does not say it is the old style.

### C2. IBM's VNI FAQ sentence is misread. [reported]
- Looks right: "you cannot add virtual network interfaces to existing instances" means no hot-add.
- Actually: it is about interface style chosen at create time. Hot-adding a network attachment to a running VNI-style server worked.
- Not re-tested for this skill.
- The FAQ also still describes the 2024 account deferral process (ended September 2024) [cited].

### C3. Detaching a VNI is asynchronous. [reported]
- Looks right: `DELETE` the attachment on server A, then `POST` the same VNI to server B at once.
- Actually: the DELETE returns 202, not 204. The VNI is still bound to A, so the attach is refused with 400 `bad_field`. A script that treats a 4xx as final then rolls back, and the rollback is refused for the same reason. The interface is left attached to nothing.
- Do: after the DELETE, poll until the attachment is gone from A, then attach to B. IP and MAC are kept. Also wait for the new VNI to reach `lifecycle_state: stable` before using it.
- Not re-tested for this skill.

### C4. Infrastructure NAT cannot be turned off on a virtual server. [cited]
- Disabling is for bare metal only. With it on, one floating IP per VNI. `docs:vpc?topic=vpc-vni-known-issues`.

## IP spoofing and MAC checks

### C5. A firewall or router next hop needs IP spoofing on, and a role most admins lack. [cited]
- Looks right: account admins can switch it on.
- Actually: only a user with the `IP Spoofing Operator` role can change it, and the role is off by default, even for administrators. IBM: if a server is a custom route's next hop, allow IP spoofing on its interface. `docs:vpc?topic=vpc-ip-spoofing-about`. Juniper vSRX guidance says the same [reported].
- Do: grant the role before the build. On a VNI the setting is on the VNI, not the interface.

### C6. The CLI cannot update spoofing on the VNI model with the legacy command. [reported]
- Actually: `instance-network-interface-update` does not work with VNIs. Use the REST API. Check `ibmcloud is -h` for a newer VNI update command before relying on this.

### C7. MAC checks cannot be turned off. [reported]
- Actually: a frame whose source MAC is not the VNI's is dropped. IP spoofing relaxes only the source IP check.

### C8. VLAN tags not in `allow_vlans` are dropped silently. [reported]
- Actually: on a bare metal VNI, a VLAN ID missing from `allow_vlans` gets no frames and no error. Add the ID to the list on every host before use.

## Servers, keys, capacity

### C9. ed25519 keys need a flag. [reported]
- `ibmcloud is key-create` assumes RSA. Add `--key-type ed25519` or the VPC rejects the key.

### C10. Bare metal capacity runs out per zone. [reported]
- Error `cannot_start_capacity`. Try every zone before changing profile.

### C11. Stock image names go stale. [cited]
- The default `images` listing hides deprecated images. A name with a build suffix that worked in spring is deprecated by autumn. Look the image up by OS family at run time. See `current-vs-retired.md`.

### C12. Two NICs on one subnet. [reported, unresolved]
- In one report only eth0 answered pings, even with spoofing on. No result. Treat as an open question, not a rule.

### C13. In the guest the interfaces are `ens3` and `ens9`, and the second one configures itself. [tested]
- On `ibm-ubuntu-26-04-1-minimal-amd64-2`, a second network attachment appeared as `ens9` with its address from DHCP, with no manual step. The default route stays on `ens3`. Do not write `eth0` and `eth1`.
- A secondary reserved IP bound to the VNI is not configured in the guest: `ip -br addr` showed only the primary. Adding it by hand was not tested.

### C14. The `virtual-network-interface` output does not show the floating IP. [tested]
- The JSON has no `floating_ips` field and the table has no row for it. Read it with `ibmcloud is floating-ip <name>` (its target is the VNI).

### C15. `key-delete` fails while a server that uses the key is still deleting. [tested]
- `instance-delete -f` returns at once ("Deletion request ... accepted"). `key-delete` then fails with `conflict_field: SSH-key still in use by 1 instance(s)`. Wait until `ibmcloud is instance <name>` says not found.

### C16. Ubuntu images refuse `root`. [tested]
- `ssh root@<ip>` with the key that works for `ubuntu` gives `Permission denied (publickey)`. IBM's bastion tutorial logs in as `root`; the connecting-to-Linux page says `ubuntu`. The second is right for these images.

## Placement groups, templates, groups, hosts

### C17. Placement groups work as IBM's page says. [tested]
- `placement-group-create --strategy host_spread` goes `pending` then `stable`; two servers created with `--placement-group` show it in `placement_target`. Delete of a group with servers fails with `placement_group_in_use`, and also right after the servers' own delete request, until the servers are gone. `instance-update` has no option to move a server out of a group. IBM shows no host, so "different hosts" is the strategy's promise, not something you can read. us-east, `vpc-infrastructure` 17.3.1.

### C18. An instance template can name the attachment, the VNI and the reserved IP, and a group makes unique names from them. [tested]
- `--pnac-name`, `--pnac-vni-name`, `--pnac-vni-rip-name` are accepted. Left out, each gets four random words (the attachment too).
- A template that names its boot volume builds one server only: a second `instance-create-from-template` fails with `Volume with name "..." already exists` unless it passes its own `--boot-volume`.
- An instance group builds members from a named template with the template name plus two random strings: server `<group>-<r>-<r>`, volume `<name>-<r>-<r>`, attachment, VNI and reserved IP the same. All start with the template's prefix. The membership name is four random words; `instance-group-membership-update --name` renames it, and a replacement comes back random.
- An instance template takes no tags: `tag-attach` gives `The specified resource type is not supported: project`. An instance group takes tags. A group's members, their VNIs and boot volumes came up with no tags, and `user_tags` in the template's boot volume did not reach them. **The cause is open:** IBM's page says a template's boot volume takes user tags and gives no setting for members, so either IBM does not support it or our commands are wrong. Do not state either as fact until one is shown. Tag them with `tag-attach` on the instance, VNI and volume CRNs; new or replacement members need it again.

### C19. A scale-out group needs its first member replaced. [tested]
- After `instance-group-update --instance-template`, the existing member keeps the old template. With a load template for new members only, the group stayed at one member for 10 minutes. `instance-group-membership-delete` on that member made the group replace it from the new template; it reached three members, one per zone, in about 10 minutes (cooldown 300 seconds).

### C20. Dedicated hosts. [tested]
- `dedicated-host-group-create`, `dedicated-host-create --profile bx2-host-152x608` (available at once), a `bx2-2x8` server on it. A `mx2-2x16` server on a balanced host is refused with `bad_field_instance_profile`. Delete the host with placement enabled: `conflict_field`. Disable placement first. A dedicated host group takes no tags; the host does.
- The hourly price was not found in the Global Catalog.

### C21. `instance-stop` returns before the server is stopped. [tested]
- The next `instance` call shows `stopping`. Wait for `stopped` before a profile change or an image from its volume (an `instance-update --profile` sent during `stopping` worked once). Reboot and resize (`bx2-2x8` to `bx2-4x16` and back) work as IBM writes. The private address of a server with a named reserved IP did not change across stop and start.

### C22. cloud-init on the Ubuntu 26.04 minimal image. [tested]
- User data with `write_files` and `runcmd` ran; `cloud-init status --long` says `done` with `extended_status: degraded done` and a `lock_passwd` warning. A server started by `runcmd` does not survive a reboot. The image has `jq` and `python3`. With the metadata service off, a token request gets no answer (curl exit 28), not an error body.
