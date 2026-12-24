plugins {
    id("com.android.application")
}

// Set by CI: -Pwallport.versionCode=… -Pwallport.versionName=… -Pwallport.defaultServer=…
val versionCodeProp = (findProperty("wallport.versionCode") as String?)?.toIntOrNull() ?: 1
val versionNameProp = (findProperty("wallport.versionName") as String?) ?: "0.1.0-dev"
val defaultServer = (findProperty("wallport.defaultServer") as String?) ?: ""

// A stable signing key lets a new build install over the old one. Without it
// (local and merge-request builds) the debug key is used.
val keystoreFile: String? = System.getenv("WALLPORT_KEYSTORE_FILE")

android {
    namespace = "io.wallport.display"
    compileSdk = 35

    defaultConfig {
        applicationId = "io.wallport.display"
        minSdk = 21
        targetSdk = 35
        versionCode = versionCodeProp
        versionName = versionNameProp
        buildConfigField("String", "DEFAULT_SERVER", "\"" + defaultServer.replace("\\", "").replace("\"", "") + "\"")
    }

    buildFeatures {
        buildConfig = true
    }

    signingConfigs {
        if (keystoreFile != null) {
            create("release") {
                storeFile = file(keystoreFile)
                storeType = "pkcs12"
                storePassword = System.getenv("WALLPORT_KEYSTORE_PASSWORD")
                keyAlias = "wallport"
                keyPassword = System.getenv("WALLPORT_KEYSTORE_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName(if (keystoreFile != null) "release" else "debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }

    lint {
        checkReleaseBuilds = false
        abortOnError = false
    }
}
