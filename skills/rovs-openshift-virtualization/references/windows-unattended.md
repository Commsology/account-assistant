# Windows VMs: unattended setup on ROVS

Measured on `example-prod-eude` (OpenShift Virtualization 4.21.17), 19 to 21 October 2026, with a Windows
Server 2022 evaluation image. Scope: one image, Windows Server 2022. Not tested: other Windows versions, and an
answer file with only the locale component.

## The rule that cost the most time

**Name the Secret key `unattend.xml`. `autounattend.xml` is silently ignored once Windows is installed.**

- The `sysprep` volume is a CD-ROM that Windows looks at during `specialize` and `oobeSystem` on an image
  that was already installed (generalised with sysprep). The file Windows looks for there is `unattend.xml`.
- `autounattend.xml` is the name for the **installer** (Windows Setup booting from the install media). It is a
  different case. The `windows-efi-installer` pipeline uses it correctly. On a sysprep CD-ROM it is ignored.
- **Symptom of the wrong name:** the VM stops on the "Hi there" region page, and the setup log
  `C:\Windows\Panther\setupact.log` shows no search of the CD-ROM. No error is shown anywhere.
- **Symptom of the right name:** the log says `Found unattend file at [D:\unattend.xml]`, and the guest goes to
  the logon screen with no pages.
- Measured on clones of one image: `autounattend.xml` failed 3 of 3, including after the cached
  `C:\Windows\Panther\unattend.xml` was deleted and sysprep run again. `unattend.xml` worked 2 of 2, on a
  re-generalised copy and on the original image.
- The second network interface is **not** the cause. An earlier explanation, a cached
  `C:\Windows\Panther\unattend.xml`, was also wrong.

## The volume

```yaml
volumes:
- name: sysprep
  sysprep:
    secret:
      name: win-sysprep      # the field is `name`. `secretName:` is silently pruned and the VM gets `sysprep: {}`
disks:
- name: sysprep
  cdrom: {bus: sata}         # a cdrom, not a disk
```

```bash
oc create secret generic win-sysprep --from-file=unattend.xml=./unattend.xml -n <namespace>
oc get vm <vm> -n <namespace> -o jsonpath='{.spec.template.spec.volumes[?(@.name=="sysprep")]}{"\n"}'   # the secret name must show
```

The answer file holds the administrator password in clear text. Put it in a Secret, not a ConfigMap. Never print
the file in a chat or a log. Generate the password, write the file with permissions `600`, and delete it
afterwards.

## An answer file that worked

The tested file was not kept, because it held a generated password. This one is rebuilt from what the test used. It was run as written on 21 October 2026 on a clone of the image, with a generated password: Administrator logged on and the first-logon command wrote `C:\ran.txt` (one run on one image; `scripts/windows-vm-from-image.sh` builds the VM). The test file used `SkipMachineOOBE` and `SkipUserOOBE` in the `oobeSystem` pass and a first-logon command that
wrote a marker file. Replace `REPLACE_ME`:

```xml
<?xml version="1.0" encoding="utf-8"?>
<unattend xmlns="urn:schemas-microsoft-com:unattend">
  <settings pass="oobeSystem">
    <component name="Microsoft-Windows-Shell-Setup" processorArchitecture="amd64"
               publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS"
               xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State">
      <OOBE>
        <HideEULAPage>true</HideEULAPage>
        <HideLocalAccountScreen>true</HideLocalAccountScreen>
        <HideOnlineAccountScreens>true</HideOnlineAccountScreens>
        <HideWirelessSetupInOOBE>true</HideWirelessSetupInOOBE>
        <ProtectYourPC>3</ProtectYourPC>
        <SkipMachineOOBE>true</SkipMachineOOBE>
        <SkipUserOOBE>true</SkipUserOOBE>
      </OOBE>
      <UserAccounts>
        <AdministratorPassword><Value>REPLACE_ME</Value><PlainText>true</PlainText></AdministratorPassword>
      </UserAccounts>
      <AutoLogon>
        <Enabled>true</Enabled><Username>Administrator</Username>
        <Password><Value>REPLACE_ME</Value><PlainText>true</PlainText></Password>
        <LogonCount>1</LogonCount>
      </AutoLogon>
      <FirstLogonCommands>
        <SynchronousCommand wcm:action="add">
          <Order>1</Order>
          <CommandLine>cmd /c echo ran > C:\ran.txt</CommandLine>
        </SynchronousCommand>
      </FirstLogonCommands>
    </component>
  </settings>
</unattend>
```

## Installing from an ISO: a different file, `autounattend.xml`

When Windows Setup runs from install media, it reads `autounattend.xml` from the media. Do not write your own for
this. Red Hat's `windows-efi-installer` Tekton pipeline (from `kubevirt-tekton-tasks`) injects its own answer
file into the ISO and builds a golden-image `DataSource`. It fetches Red Hat's ConfigMaps (`windows2k22-autounattend`
and others) at run time from the project's `main` branch, so none is left on the cluster. Run it in your own
namespace:

```bash
oc get pipeline windows-efi-installer -n openshift-virtualization-os-images -o json \
  | jq 'del(.metadata) | .metadata = {name:"windows-efi-installer", namespace:"<namespace>"}' | oc apply -f -
```

```yaml
apiVersion: tekton.dev/v1
kind: PipelineRun
metadata: {name: windows-efi-installer-run, namespace: <namespace>}
spec:
  pipelineRef: {name: windows-efi-installer}
  timeout: 3h0m0s
  params:
  - {name: winImageDownloadURL, value: "<URL of the Windows ISO>"}   # fetched by a pod in the cluster
  - {name: acceptEula, value: "true"}            # this is acceptance of the Microsoft licence. The person who owns the licence decides it.
  - {name: autounattendConfigMapName, value: "windows2k22-autounattend"}
  - {name: instanceTypeName, value: "u1.large"}
  - {name: preferenceName, value: "windows.2k22.virtio"}
  - {name: baseDvName, value: "win2022-golden"}
  - {name: isoDVName, value: "win2022-golden-iso"}
  - {name: useBiosMode, value: "false"}
```

Measured 14 September 2026 on a ROVS cluster: 11 minutes 28 seconds to `Succeeded` for a Windows Server 2022
evaluation ISO. Only `windows2k22-autounattend` was run. This was not re-run on 21 October 2026, because the
run accepts a licence. IBM's entitlement table lists Pipelines as not entitled under OVE. Use it only to build boot sources. Check your own entitlement. The install by hand needs no Pipelines.

## Cloning an image from another namespace

A CDI clone across namespaces needs a `Role` with `create` on `datavolumes/source` in the **source** namespace,
and a binding of it to the `default` service account of the **target** namespace. Without it the clone waits.

## Running commands and reading the screen in a Windows guest

- A Windows guest allows the QEMU agent's `guest-exec`. A Linux guest on this platform blocked `guest-exec` and
  `guest-file-open`, so use SSH with a key from cloud-init there. For Windows, run `virsh qemu-agent-command` in
  the `compute` container of the `virt-launcher` pod.
- A black VNC screenshot is usually a sleeping display. Wake it with `virsh send-key <domain> KEY_LEFTSHIFT` in
  the same container, then read the screenshot through `oc get --raw` on the VMI's `vnc/screenshot` subresource.

## Pitfalls

- A VM with `runStrategy: Always` restarts after the guest runs `sysprep /shutdown`. Set `runStrategy: Manual`
  first when you generalise an image inside a VM.
- The console may ask for a licence acceptance or a password. Those steps belong to the cluster owner.
