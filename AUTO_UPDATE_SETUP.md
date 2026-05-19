# Auto-Update Setup Guide

This guide explains how to configure and use the auto-update feature for Sade IDE.

## Prerequisites

1. **GitHub Repository**: The project must be hosted on GitHub
2. **GitHub Token**: A personal access token with `repo` scope
3. **Updated package.json**: Already configured in this project

## GitHub Configuration

### 1. Update package.json

The `package.json` already has the build configuration:

```json
{
  "build": {
    "appId": "com.sade.ide",
    "productName": "Sade IDE",
    "publish": {
      "provider": "github",
      "owner": "sade-team",
      "repo": "project_origin"
    }
  }
}
```

**Important**: Update the `owner` and `repo` fields to match your actual GitHub repository.

### 2. Set Up GitHub Token

1. Go to GitHub Settings → Developer Settings → Personal Access Tokens → Tokens (classic)
2. Generate a new token with `repo` scope
3. Set the token as an environment variable:

```bash
# Windows (PowerShell)
$env:GH_TOKEN="your_github_token_here"

# Windows (Command Prompt)
set GH_TOKEN=your_github_token_here

# Linux/Mac
export GH_TOKEN="your_github_token_here"
```

### 3. Configure GitHub Actions (Optional)

For automated builds, create `.github/workflows/release.yml`:

```yaml
name: Release

on:
  push:
    tags:
      - 'v*'

jobs:
  release:
    runs-on: windows-latest
    steps:
      - uses: actions/checkout@v3
      - uses: actions/setup-node@v3
        with:
          node-version: '18'
      - run: npm ci
      - run: npm run build:publish
        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

## Building and Publishing

### Manual Build and Publish

```bash
# Navigate to the Electron project
cd sad-ide-electron

# Set GitHub token
$env:GH_TOKEN="your_token"

# Build and publish to GitHub Releases
npm run build:publish
```

This will:
1. Build the Windows installer (NSIS) and ZIP
2. Create a GitHub Release with the built artifacts
3. Upload the release to GitHub

### Version Management

Update the version in `package.json` before each release:

```json
{
  "version": "2.0.1"
}
```

Then tag and push:

```bash
git tag v2.0.1
git push origin v2.0.1
```

## How Auto-Update Works

### On Application Startup

1. The app checks for updates automatically after 5 seconds (production only)
2. If an update is available, a dialog is shown with:
   - Current version
   - New version
   - Release notes
   - Download button

### Manual Update Check

Users can manually check for updates via:
- **Help menu** → **Check for Updates**

### Update Process

1. User clicks "Download Update"
2. Progress bar shows download status
3. When download completes, "Install & Restart" button appears
4. User clicks to install and restart
5. App closes, installer runs, app reopens with new version

## Testing Auto-Update

### Local Testing

To test without publishing to GitHub:

1. Build a local version:
   ```bash
   npm run build:win
   ```

2. Manually test the update dialog by calling:
   ```javascript
   // In renderer process
   ipcRenderer.send('check-for-updates');
   ```

### Testing with GitHub

1. Publish version 2.0.0
2. Update version to 2.0.1 in package.json
3. Build and publish version 2.0.1
4. Install version 2.0.0
5. Run the app - it should detect version 2.0.1

## Troubleshooting

### Update Not Detected

- Check that the version in package.json is incremented
- Verify GitHub Release exists with the correct version tag
- Ensure the release has the built artifacts (.exe, .zip)
- Check console for error messages

### Download Fails

- Verify GitHub token has correct permissions
- Check internet connection
- Ensure GitHub repository is public or token has access

### Installation Fails

- Ensure app is not running during install
- Check Windows permissions
- Verify antivirus is not blocking the installer

## Security Notes

- Never commit GitHub tokens to the repository
- Use environment variables or secret managers
- Sign releases with code signing certificates for production
- Keep GitHub tokens rotated regularly

## Customization

### Change Update Check Interval

In `main.js`, modify the timeout:

```javascript
setTimeout(() => {
  autoUpdater.checkForUpdates();
}, 5000); // Change from 5000ms to desired interval
```

### Disable Auto-Check

Remove the auto-check code from `app.whenReady()`:

```javascript
app.whenReady().then(() => {
  createWindow();
  // Remove the setTimeout block
});
```

### Change Update Server

To use a custom update server instead of GitHub, modify `package.json`:

```json
{
  "build": {
    "publish": {
      "provider": "generic",
      "url": "https://your-server.com/updates"
    }
  }
}
```

## Additional Resources

- [electron-builder documentation](https://www.electron.build/)
- [electron-updater documentation](https://www.electron.build/auto-update)
- [GitHub Releases API](https://docs.github.com/en/rest/releases)
