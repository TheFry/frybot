The final image runs as node (UID/GID 1000). Before deploying, ensure the
Nomad shared volume mounted at /frybot_media is writable by that identity
in both clip and command tasks. A host mount hides the directory in the image.
No build toolchain or package lifecycle scripts are needed. Local playback
and integration tests require FFmpeg with libopus enabled. Voice playback
uses an Ogg Opus stream with fixed 15% volume and 20 ms packets; Discord
demuxes it without loading a native Node encoder.
