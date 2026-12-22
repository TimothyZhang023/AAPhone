# Build and install only the published plugin files. Never walk a user's data directory.
$localPluginFiles = @(
    'plugin.json'
    'mcp.json'
    '.codex-plugin/plugin.json'
    '.mcp.json'
    'assets/logo.svg'
    'assets/scrcpy-LICENSE.txt'
    'assets/THIRD-PARTY.txt'
    'skills/android-phone/SKILL.md'
    'skills/android-phone/agents/openai.yaml'
    'skills/android-phone/scripts/phone.mjs'
    'bin/aaphone-mcp.exe'
)
$dotsPluginFiles = @(
    'plugin.json'
    'assets/logo.svg'
    'skills/phone-via-computer/SKILL.md'
    'skills/phone-via-computer/agents/openai.yaml'
)
