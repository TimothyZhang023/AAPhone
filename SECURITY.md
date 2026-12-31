# Security policy

**English** · [简体中文](SECURITY.zh-CN.md)

## Report privately

Use **Security → Report a vulnerability** on the [repository](https://github.com/TimothyZhang023/AAPhone/security) when that option is available. Otherwise contact a maintainer privately. If you have no private contact, open a new issue asking for a private reporting channel. Leave the details out of the public issue.

Include the affected version or commit, operating systems, component, expected behavior, observed behavior and impact. Use synthetic data. Omit device identifiers, addresses, notification contents, screenshots of personal data, session cookies, pairing codes, passwords and signing material. Keep reports private while maintainers assess affected versions and coordinate a fix.

## If access is no longer trusted

1. Stop LAN sharing on the computer, change the sharing password and disconnect untrusted ADB computers in Android Developer options. Closing the window can leave sharing active in the tray.
2. Pause notification sync on Android, revoke notification access if appropriate and clear desktop history separately. Check downloaded screenshots, recordings, chat history and clipboard history on each receiving device.
3. Remove untrusted computer or plugin access in your AI client. Review the [data paths](docs/compliance.md) and re-enable only what you need.

## Maintainer response

Triage against the current source and the affected tagged build. Publish affected versions and upgrade steps with the fix. Older builds have no promised backport schedule. If signing material may have been disclosed, pause the affected release jobs, restrict access, preserve private evidence and follow the issuer's recovery procedure. Deleting a log does not revoke a credential. Plan Android update compatibility before replacing a signing key.
