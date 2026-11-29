## Install (Debian / Ubuntu, GNOME)
**Dependencies**
```bash
sudo apt install -y pulseaudio-utils gstreamer1.0-tools gstreamer1.0-plugins-base gstreamer1.0-plugins-good
```
**Dowbload and install**
```bash
curl -fL "https://github.com/saimum10/gnome-shell-extension-gsconnect/releases/latest/download/gsconnect@andyholmes.github.io.zip" -o gsconnect.zip \
&& gnome-extensions install --force gsconnect.zip \
&& gnome-extensions enable gsconnect@andyholmes.github.io
```

Then **log out and log back in** (Wayland) or press `Alt+F2`, type `r`, Enter (X11) so GNOME Shell loads the extension.

- `pulseaudio-utils` provides `parec`, `pacat` and `pactl` for the audio/mic streaming (works with PipeWire via `pipewire-pulse` too).
- The extension keeps the original UUID `gsconnect@andyholmes.github.io`, so it replaces the official GSConnect. Remove the distro package first if you have it: `sudo apt remove gnome-shell-extension-gsconnect`.
- Install the matching patched Android app from the same release page (`kdeconnect-audiostream-release.apk`).

## Uninstall

```bash
gnome-extensions uninstall gsconnect@andyholmes.github.io
```

## Applying the patches (maintainers)

Run these from the root of each cloned repo. `git apply --check` tests the patch first and prints nothing if it applies cleanly.

**Extension (GSConnect):**

```bash
git apply --check gsconnect-audiostream-ci.patch
git apply gsconnect-audiostream-ci.patch
git add -A
git commit -m "Add audiostream/micstream plugins and CI build"
git push origin main
```

**Android (KDE Connect):**

```bash
git apply --check kdeconnect-android-audiostream-ci.patch
git apply kdeconnect-android-audiostream-ci.patch
git add -A
git commit -m "Add audiostream/micstream plugins and APK CI build"
git push origin main   # use master if that is your default branch
```

In each repo, enable **Settings → Actions → General → Workflow permissions → Read and write permissions**, otherwise uploading files to a Release fails.


GitHub Actions builds the extension zip (or the APKs) and attaches it to the Release automatically.
