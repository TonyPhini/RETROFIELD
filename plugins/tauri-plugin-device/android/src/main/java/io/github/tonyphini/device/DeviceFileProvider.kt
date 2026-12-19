package io.github.tonyphini.device

import androidx.core.content.FileProvider

/// FileProvider del plugin: una classe propria, perché l'app ne dichiara già uno con il nome
/// di base e il manifest unito non ne accetta due uguali.
class DeviceFileProvider : FileProvider()
