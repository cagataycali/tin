#!/bin/sh
# The web build of the compiler (bootstrap.sh): the data modules a JavaScript host never asks for (the WASI and native
# runtime shims, the C sources of native programs, robot asset lists, the no-JavaScript runtime, the tin new templates)
# become empty stand-ins, which takes the module from 5.8 MB to 2 MB. Everything build, check and caps do for a
# JavaScript host is the same code (tests/web-tinc.test.ts compares the bytes).
#   sh bootstrap/web-stubs.sh <folder holding a copy of compiler/*.tin>
put() { cat > "$1"; }
put "$1/shims.tin" <<'TIN'
fn shimBase64(name: string): string => ""
TIN
put "$1/native-src.tin" <<'TIN'
fn nativeSrcNames(): string[] => []
fn nativeSrc(name: string): string => ""
TIN
put "$1/robot-assets.tin" <<'TIN'
type RFile = { path: string, sha: string, size: int }
type RAssets = { id: string, dir: string, files: RFile[], txt: string }
fn menagerieRaw(): string => ""
fn robotAssetList(): RAssets[] => []
TIN
put "$1/nojs-data.tin" <<'TIN'
fn agentsTailSource(providers: bool): string => ""
fn otelSourceText(http: bool): string => ""
fn otelServerText(): string => ""
fn jsobjHelpersSource(): string => ""
fn njI64Helper(): string => ""
fn njFieldsHelper(): string => ""
fn njNumtextHelper(): string => ""
fn serveText(i: int): string => ""
fn endpointFnsText(): string => ""
fn askFnsText(native: bool): string => ""
fn wsFnsText(): string => ""
fn mcpFnsText(): string => ""
fn mcpProtocolVersions(): string[] => []
fn mcpClientCore(): string => ""
fn mcpClientStdio(): string => ""
fn mcpClientNoStdio(): string => ""
fn mcpClientHttp(): string => ""
fn mcpClientNoHttp(): string => ""
fn interopClientText(): string => ""
fn pyBridgeText(): string => ""
fn jsBridgeText(): string => ""
fn voiceCoreText(): string => ""
fn voiceDevicesText(): string => ""
fn voiceSocketText(): string => ""
fn voiceOpenaiText(openai: bool): string => ""
TIN
put "$1/scaffold.tin" <<'TIN'
fn scaffoldTemplates(): string[] => []
fn scaffoldFiles(template: string): (string, string)[] => []
TIN
