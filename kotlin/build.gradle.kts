plugins {
    kotlin("jvm") version "2.2.20"
    `java-library`
}

group = "com.jojoscreations"
version = "0.1.0"

repositories { mavenCentral() }

dependencies {
    // X25519, HPKE (RFC 9180) and AES-GCM-SIV (RFC 8452): Android's own providers lack all three below API 33.
    api("org.bouncycastle:bcprov-jdk18on:1.84")
    api("org.jetbrains.kotlinx:kotlinx-serialization-json:1.9.0")
    testImplementation(kotlin("test"))
}

// Bytecode for Java 17, what the Android app compiles against, built by whatever JDK runs Gradle.
java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}
kotlin { compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) } }

tasks.test {
    useJUnitPlatform()
    val vectors = rootDir.resolve("../test/vectors").canonicalFile
    // An input, so a changed vector reruns the tests instead of reporting the last result as up to date.
    inputs.dir(vectors)
    systemProperty("keepwell.vectors", vectors.path)
    // The interop tests run the TypeScript desktop from the repository root with Node.
    inputs.dir(rootDir.resolve("../src"))
    inputs.dir(rootDir.resolve("../test/interop"))
    systemProperty("keepwell.root", rootDir.resolve("..").canonicalPath)
    testLogging { events("passed", "failed"); exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL }
}
