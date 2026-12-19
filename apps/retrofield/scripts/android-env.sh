# Variabili per compilare l'app Android sul Mac (Homebrew: openjdk@17, android-commandlinetools).
# Uso, dal Terminale:  source apps/retrofield/scripts/android-env.sh
# poi, in apps/retrofield:  npx tauri android build --apk   (oppure: npx tauri android dev)

export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home
export ANDROID_HOME="$HOME/Library/Android/sdk"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
# L'NDK installato più recente.
NDK_HOME="$(ls -d "$ANDROID_HOME"/ndk/* 2>/dev/null | sort -V | tail -1)"
export NDK_HOME
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:/opt/homebrew/share/android-commandlinetools/cmdline-tools/latest/bin:$PATH"
