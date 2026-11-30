plugins {
    id("com.android.application")
}

android {
    namespace = "com.jojoscreations.keepwell.phonetest"
    compileSdk = 36
    defaultConfig {
        applicationId = "com.jojoscreations.keepwell.phonetest"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "1.0"
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    // The page built by `node test/phone/build.mjs` is the app's only asset.
    sourceSets["main"].assets.srcDir("../../dist")
}

val requireTestPage by tasks.registering {
    doLast {
        check(file("../../dist/index.html").exists()) { "test/phone/dist/index.html is missing: run `node test/phone/build.mjs` first" }
    }
}
tasks.named("preBuild") { dependsOn(requireTestPage) }

dependencies {
    implementation("androidx.webkit:webkit:1.12.1")
}
