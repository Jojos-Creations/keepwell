pluginManagement {
    // Central first: the Kotlin plugin and its BOM live there, and the plugin portal's mirror of them can miss.
    repositories {
        mavenCentral()
        gradlePluginPortal()
    }
}

rootProject.name = "keepwell"
