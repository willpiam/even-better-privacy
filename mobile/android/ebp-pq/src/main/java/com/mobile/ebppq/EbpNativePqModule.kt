package com.mobile.ebppq

import android.util.Base64
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableMap
import java.util.Arrays

class EbpNativePqModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  companion object {
    val loaded: Boolean = try {
      System.loadLibrary("ebp_pq")
      true
    } catch (_: UnsatisfiedLinkError) {
      false
    }
  }

  override fun getName(): String = "EbpNativePq"

  private fun decodeB64(value: String): ByteArray =
    if (value.isEmpty()) ByteArray(0) else Base64.decode(value, Base64.DEFAULT)

  private fun encodeB64(bytes: ByteArray): String =
    Base64.encodeToString(bytes, Base64.NO_WRAP)

  private fun pairMap(firstKey: String, secondKey: String, pair: Array<ByteArray>, clearSecond: Boolean): WritableMap {
    val map = Arguments.createMap()
    try {
      map.putString(firstKey, encodeB64(pair[0]))
      map.putString(secondKey, encodeB64(pair[1]))
      return map
    } finally {
      if (clearSecond) Arrays.fill(pair[1], 0.toByte())
    }
  }

  @ReactMethod(isBlockingSynchronousMethod = true)
  fun isAvailable(): Boolean = loaded

  @ReactMethod(isBlockingSynchronousMethod = true)
  fun slhDsaKeygen(variant: String, seedB64: String): WritableMap {
    val seed = if (seedB64.isEmpty()) null else decodeB64(seedB64)
    try {
      val pair = nativeSlhDsaKeygen(variant, seed)
      return pairMap("publicKey", "secretKey", pair, true)
    } finally {
      if (seed != null) Arrays.fill(seed, 0.toByte())
    }
  }

  @ReactMethod(isBlockingSynchronousMethod = true)
  fun slhDsaSign(variant: String, messageB64: String, secretKeyB64: String): String {
    val message = decodeB64(messageB64)
    val secretKey = decodeB64(secretKeyB64)
    try {
      return encodeB64(nativeSlhDsaSign(variant, message, secretKey))
    } finally {
      Arrays.fill(secretKey, 0.toByte())
    }
  }

  @ReactMethod(isBlockingSynchronousMethod = true)
  fun slhDsaVerify(variant: String, signatureB64: String, messageB64: String, publicKeyB64: String): Boolean {
    return nativeSlhDsaVerify(variant, decodeB64(signatureB64), decodeB64(messageB64), decodeB64(publicKeyB64))
  }

  @ReactMethod(isBlockingSynchronousMethod = true)
  fun mlDsaKeygen(variant: String, seedB64: String): WritableMap {
    val seed = if (seedB64.isEmpty()) null else decodeB64(seedB64)
    try {
      val pair = nativeMlDsaKeygen(variant, seed)
      return pairMap("publicKey", "secretKey", pair, true)
    } finally {
      if (seed != null) Arrays.fill(seed, 0.toByte())
    }
  }

  @ReactMethod(isBlockingSynchronousMethod = true)
  fun mlDsaSign(variant: String, messageB64: String, secretKeyB64: String): String {
    val message = decodeB64(messageB64)
    val secretKey = decodeB64(secretKeyB64)
    try {
      return encodeB64(nativeMlDsaSign(variant, message, secretKey))
    } finally {
      Arrays.fill(secretKey, 0.toByte())
    }
  }

  @ReactMethod(isBlockingSynchronousMethod = true)
  fun mlDsaVerify(variant: String, signatureB64: String, messageB64: String, publicKeyB64: String): Boolean {
    return nativeMlDsaVerify(variant, decodeB64(signatureB64), decodeB64(messageB64), decodeB64(publicKeyB64))
  }

  @ReactMethod(isBlockingSynchronousMethod = true)
  fun mlKemKeygen(variant: String, seedB64: String): WritableMap {
    val seed = if (seedB64.isEmpty()) null else decodeB64(seedB64)
    try {
      val pair = nativeMlKemKeygen(variant, seed)
      return pairMap("publicKey", "secretKey", pair, true)
    } finally {
      if (seed != null) Arrays.fill(seed, 0.toByte())
    }
  }

  @ReactMethod(isBlockingSynchronousMethod = true)
  fun mlKemEncapsulate(variant: String, publicKeyB64: String): WritableMap {
    val pair = nativeMlKemEncapsulate(variant, decodeB64(publicKeyB64))
    return pairMap("cipherText", "sharedSecret", pair, true)
  }

  @ReactMethod(isBlockingSynchronousMethod = true)
  fun mlKemDecapsulate(variant: String, ciphertextB64: String, secretKeyB64: String): String {
    val secretKey = decodeB64(secretKeyB64)
    val shared = try {
      nativeMlKemDecapsulate(variant, decodeB64(ciphertextB64), secretKey)
    } finally {
      Arrays.fill(secretKey, 0.toByte())
    }
    try {
      return encodeB64(shared)
    } finally {
      Arrays.fill(shared, 0.toByte())
    }
  }

  @ReactMethod(isBlockingSynchronousMethod = true)
  fun frodoKem1344Keygen(seedB64: String): WritableMap {
    val seed = if (seedB64.isEmpty()) null else decodeB64(seedB64)
    try {
      val pair = nativeFrodo1344Keygen(seed)
      return pairMap("publicKey", "secretKey", pair, true)
    } finally {
      if (seed != null) Arrays.fill(seed, 0.toByte())
    }
  }

  @ReactMethod(isBlockingSynchronousMethod = true)
  fun frodoKem1344Encapsulate(publicKeyB64: String, seedB64: String): WritableMap {
    val seed = if (seedB64.isEmpty()) null else decodeB64(seedB64)
    try {
      val pair = nativeFrodo1344Encapsulate(decodeB64(publicKeyB64), seed)
      return pairMap("cipherText", "sharedSecret", pair, true)
    } finally {
      if (seed != null) Arrays.fill(seed, 0.toByte())
    }
  }

  @ReactMethod(isBlockingSynchronousMethod = true)
  fun frodoKem1344Decapsulate(ciphertextB64: String, secretKeyB64: String): String {
    val secretKey = decodeB64(secretKeyB64)
    val shared = try {
      nativeFrodo1344Decapsulate(decodeB64(ciphertextB64), secretKey)
    } finally {
      Arrays.fill(secretKey, 0.toByte())
    }
    try {
      return encodeB64(shared)
    } finally {
      Arrays.fill(shared, 0.toByte())
    }
  }

  private external fun nativeSlhDsaKeygen(variant: String, seed: ByteArray?): Array<ByteArray>
  private external fun nativeSlhDsaSign(variant: String, message: ByteArray, secretKey: ByteArray): ByteArray
  private external fun nativeSlhDsaVerify(variant: String, signature: ByteArray, message: ByteArray, publicKey: ByteArray): Boolean
  private external fun nativeMlDsaKeygen(variant: String, seed: ByteArray?): Array<ByteArray>
  private external fun nativeMlDsaSign(variant: String, message: ByteArray, secretKey: ByteArray): ByteArray
  private external fun nativeMlDsaVerify(variant: String, signature: ByteArray, message: ByteArray, publicKey: ByteArray): Boolean
  private external fun nativeMlKemKeygen(variant: String, seed: ByteArray?): Array<ByteArray>
  private external fun nativeMlKemEncapsulate(variant: String, publicKey: ByteArray): Array<ByteArray>
  private external fun nativeMlKemDecapsulate(variant: String, ciphertext: ByteArray, secretKey: ByteArray): ByteArray
  private external fun nativeFrodo1344Keygen(seed: ByteArray?): Array<ByteArray>
  private external fun nativeFrodo1344Encapsulate(publicKey: ByteArray, seed: ByteArray?): Array<ByteArray>
  private external fun nativeFrodo1344Decapsulate(ciphertext: ByteArray, secretKey: ByteArray): ByteArray
}
