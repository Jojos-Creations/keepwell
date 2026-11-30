plugins {
    // AGP 9 compiles Kotlin itself, so there is no separate Kotlin plugin; it needs Gradle 9.
    id("com.android.application") version "9.4.1" apply false
}
