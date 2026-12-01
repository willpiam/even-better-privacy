#include <jni.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include <openssl/core_names.h>
#include <openssl/crypto.h>
#include <openssl/err.h>
#include <openssl/evp.h>
#include <openssl/params.h>
#include <openssl/rand.h>

#include "api_frodo1344.h"

#if OPENSSL_VERSION_NUMBER < 0x30500000L
#error "OpenSSL 3.5+ is required for SLH-DSA, ML-DSA, and ML-KEM"
#endif

static const uint8_t kEmptyBytes[1] = {0};

static void throw_exception(JNIEnv *env, const char *cls_name, const char *msg) {
  jclass cls = (*env)->FindClass(env, cls_name);
  if (cls != NULL) {
    (*env)->ThrowNew(env, cls, msg);
    (*env)->DeleteLocalRef(env, cls);
  }
}

static void throw_illegal_arg(JNIEnv *env, const char *msg) {
  throw_exception(env, "java/lang/IllegalArgumentException", msg);
}

static void throw_runtime(JNIEnv *env, const char *msg) {
  throw_exception(env, "java/lang/RuntimeException", msg);
}

typedef struct {
  const char *ebp_name;
  const char *ossl_name;
  size_t seed_len;
} pq_variant_t;

static const pq_variant_t kSlhDsaVariants[] = {
  {"slh_dsa_sha2_128f", "SLH-DSA-SHA2-128f", 48},
  {"slh_dsa_sha2_128s", "SLH-DSA-SHA2-128s", 48},
  {"slh_dsa_sha2_192f", "SLH-DSA-SHA2-192f", 72},
  {"slh_dsa_sha2_192s", "SLH-DSA-SHA2-192s", 72},
  {"slh_dsa_sha2_256f", "SLH-DSA-SHA2-256f", 96},
  {"slh_dsa_sha2_256s", "SLH-DSA-SHA2-256s", 96},
  {"slh_dsa_shake_128f", "SLH-DSA-SHAKE-128f", 48},
  {"slh_dsa_shake_128s", "SLH-DSA-SHAKE-128s", 48},
  {"slh_dsa_shake_192f", "SLH-DSA-SHAKE-192f", 72},
  {"slh_dsa_shake_192s", "SLH-DSA-SHAKE-192s", 72},
  {"slh_dsa_shake_256f", "SLH-DSA-SHAKE-256f", 96},
  {"slh_dsa_shake_256s", "SLH-DSA-SHAKE-256s", 96},
};

static const pq_variant_t kMlDsaVariants[] = {
  {"ml_dsa44", "ML-DSA-44", 32},
  {"ml_dsa65", "ML-DSA-65", 32},
  {"ml_dsa87", "ML-DSA-87", 32},
};

static const pq_variant_t kMlKemVariants[] = {
  {"ml_kem512", "ML-KEM-512", 64},
  {"ml_kem768", "ML-KEM-768", 64},
  {"ml_kem1024", "ML-KEM-1024", 64},
};

static const pq_variant_t *find_variant(
    JNIEnv *env,
    jstring jvariant,
    const pq_variant_t *table,
    size_t count) {
  if (jvariant == NULL) return NULL;
  const char *name = (*env)->GetStringUTFChars(env, jvariant, NULL);
  if (name == NULL) return NULL;
  const pq_variant_t *found = NULL;
  for (size_t i = 0; i < count; i++) {
    if (strcmp(name, table[i].ebp_name) == 0) {
      found = &table[i];
      break;
    }
  }
  (*env)->ReleaseStringUTFChars(env, jvariant, name);
  return found;
}

static jbyteArray make_byte_array(JNIEnv *env, const uint8_t *data, size_t len) {
  jbyteArray out = (*env)->NewByteArray(env, (jsize)len);
  if (out == NULL) return NULL;
  if (len > 0) {
    (*env)->SetByteArrayRegion(env, out, 0, (jsize)len, (const jbyte *)data);
  }
  return out;
}

static jobjectArray make_pair(
    JNIEnv *env,
    const uint8_t *first,
    size_t first_len,
    const uint8_t *second,
    size_t second_len) {
  jclass byte_array_cls = (*env)->FindClass(env, "[B");
  if (byte_array_cls == NULL) return NULL;
  jobjectArray pair = (*env)->NewObjectArray(env, 2, byte_array_cls, NULL);
  (*env)->DeleteLocalRef(env, byte_array_cls);
  if (pair == NULL) return NULL;

  jbyteArray a = make_byte_array(env, first, first_len);
  jbyteArray b = make_byte_array(env, second, second_len);
  if (a == NULL || b == NULL) {
    if (a != NULL) (*env)->DeleteLocalRef(env, a);
    if (b != NULL) (*env)->DeleteLocalRef(env, b);
    (*env)->DeleteLocalRef(env, pair);
    return NULL;
  }
  (*env)->SetObjectArrayElement(env, pair, 0, a);
  (*env)->SetObjectArrayElement(env, pair, 1, b);
  (*env)->DeleteLocalRef(env, a);
  (*env)->DeleteLocalRef(env, b);
  return pair;
}

static uint8_t *copy_jbytes(JNIEnv *env, jbyteArray arr, size_t *out_len) {
  jsize n = (*env)->GetArrayLength(env, arr);
  *out_len = (size_t)n;
  if (n == 0) return NULL;
  uint8_t *buf = (uint8_t *)malloc((size_t)n);
  if (buf == NULL) return NULL;
  (*env)->GetByteArrayRegion(env, arr, 0, n, (jbyte *)buf);
  return buf;
}

static EVP_PKEY *import_evp_key(
    const char *ossl_name,
    const uint8_t *raw,
    size_t len,
    int is_private) {
  EVP_PKEY_CTX *ctx = NULL;
  EVP_PKEY *key = NULL;
  OSSL_PARAM params[2];
  if (!ossl_name || !raw || !len) return NULL;
  params[0] = OSSL_PARAM_construct_octet_string(
      is_private ? OSSL_PKEY_PARAM_PRIV_KEY : OSSL_PKEY_PARAM_PUB_KEY,
      (void *)raw,
      len);
  params[1] = OSSL_PARAM_construct_end();
  ctx = EVP_PKEY_CTX_new_from_name(NULL, ossl_name, NULL);
  if (!ctx ||
      EVP_PKEY_fromdata_init(ctx) <= 0 ||
      EVP_PKEY_fromdata(
          ctx,
          &key,
          is_private ? EVP_PKEY_KEYPAIR : EVP_PKEY_PUBLIC_KEY,
          params) <= 0) {
    EVP_PKEY_free(key);
    key = NULL;
  }
  EVP_PKEY_CTX_free(ctx);
  return key;
}

static jobjectArray evp_keygen_pair(
    JNIEnv *env,
    const pq_variant_t *variant,
    jbyteArray jseed) {
  EVP_PKEY_CTX *ctx = NULL;
  EVP_PKEY *key = NULL;
  uint8_t *seed = NULL;
  size_t seed_len = 0;
  uint8_t *pub = NULL;
  uint8_t *priv = NULL;
  size_t pub_len = 0;
  size_t priv_len = 0;
  jobjectArray result = NULL;

  ERR_clear_error();

  if (jseed != NULL) {
    seed = copy_jbytes(env, jseed, &seed_len);
    if (seed_len != variant->seed_len || seed == NULL) {
      throw_illegal_arg(env, "Invalid key generation seed length");
      goto done;
    }
  }

  ctx = EVP_PKEY_CTX_new_from_name(NULL, variant->ossl_name, NULL);
  if (!ctx || EVP_PKEY_keygen_init(ctx) <= 0) {
    throw_runtime(env, "Failed to initialize native PQ keygen");
    goto done;
  }
  if (seed != NULL) {
    OSSL_PARAM params[2];
    params[0] = OSSL_PARAM_construct_octet_string("seed", (void *)seed, seed_len);
    params[1] = OSSL_PARAM_construct_end();
    if (EVP_PKEY_CTX_set_params(ctx, params) <= 0) {
      throw_runtime(env, "Failed to apply deterministic keygen seed");
      goto done;
    }
  }

  if (EVP_PKEY_generate(ctx, &key) <= 0 ||
      EVP_PKEY_get_octet_string_param(key, OSSL_PKEY_PARAM_PUB_KEY, NULL, 0, &pub_len) <= 0 ||
      EVP_PKEY_get_octet_string_param(key, OSSL_PKEY_PARAM_PRIV_KEY, NULL, 0, &priv_len) <= 0) {
    throw_runtime(env, "Native PQ keygen failed");
    goto done;
  }

  pub = (uint8_t *)malloc(pub_len);
  priv = (uint8_t *)malloc(priv_len);
  if (!pub || !priv ||
      EVP_PKEY_get_octet_string_param(key, OSSL_PKEY_PARAM_PUB_KEY, pub, pub_len, &pub_len) <= 0 ||
      EVP_PKEY_get_octet_string_param(key, OSSL_PKEY_PARAM_PRIV_KEY, priv, priv_len, &priv_len) <= 0) {
    throw_runtime(env, "Failed to export native PQ key pair");
    goto done;
  }

  result = make_pair(env, pub, pub_len, priv, priv_len);

done:
  if (seed) {
    OPENSSL_cleanse(seed, seed_len);
    free(seed);
  }
  if (priv) {
    OPENSSL_cleanse(priv, priv_len);
    free(priv);
  }
  free(pub);
  EVP_PKEY_free(key);
  EVP_PKEY_CTX_free(ctx);
  return result;
}

static jbyteArray evp_sign_message(
    JNIEnv *env,
    const pq_variant_t *variant,
    jbyteArray jmsg,
    jbyteArray jsk) {
  EVP_PKEY *key = NULL;
  EVP_MD_CTX *mdctx = NULL;
  uint8_t *msg = NULL;
  size_t msg_len = 0;
  uint8_t *sk = NULL;
  size_t sk_len = 0;
  uint8_t *sig = NULL;
  size_t sig_len = 0;
  jbyteArray result = NULL;

  ERR_clear_error();

  if (jmsg == NULL || jsk == NULL) {
    throw_illegal_arg(env, "Message and secret key are required");
    goto done;
  }
  msg = copy_jbytes(env, jmsg, &msg_len);
  if (msg_len > 0 && msg == NULL) {
    throw_runtime(env, "Out of memory");
    goto done;
  }
  sk = copy_jbytes(env, jsk, &sk_len);
  if (sk_len == 0 || sk == NULL) {
    throw_illegal_arg(env, "Invalid secret key");
    goto done;
  }

  key = import_evp_key(variant->ossl_name, sk, sk_len, 1);
  mdctx = EVP_MD_CTX_new();
  const uint8_t *msg_ptr = msg_len > 0 ? msg : kEmptyBytes;
  if (!key || !mdctx ||
      EVP_DigestSignInit(mdctx, NULL, NULL, NULL, key) <= 0 ||
      EVP_DigestSign(mdctx, NULL, &sig_len, msg_ptr, msg_len) <= 0) {
    throw_runtime(env, "Native PQ sign initialization failed");
    goto done;
  }
  sig = (uint8_t *)malloc(sig_len);
  if (!sig || EVP_DigestSign(mdctx, sig, &sig_len, msg_ptr, msg_len) <= 0) {
    throw_runtime(env, "Native PQ signing failed");
    goto done;
  }

  result = make_byte_array(env, sig, sig_len);

done:
  if (sk) {
    OPENSSL_cleanse(sk, sk_len);
    free(sk);
  }
  free(msg);
  free(sig);
  EVP_MD_CTX_free(mdctx);
  EVP_PKEY_free(key);
  return result;
}

static jboolean evp_verify_message(
    JNIEnv *env,
    const pq_variant_t *variant,
    jbyteArray jsig,
    jbyteArray jmsg,
    jbyteArray jpk) {
  EVP_PKEY *key = NULL;
  EVP_MD_CTX *mdctx = NULL;
  uint8_t *sig = NULL;
  size_t sig_len = 0;
  uint8_t *msg = NULL;
  size_t msg_len = 0;
  uint8_t *pk = NULL;
  size_t pk_len = 0;
  jboolean ok = JNI_FALSE;

  ERR_clear_error();

  if (jsig == NULL || jmsg == NULL || jpk == NULL) {
    return JNI_FALSE;
  }
  sig = copy_jbytes(env, jsig, &sig_len);
  msg = copy_jbytes(env, jmsg, &msg_len);
  pk = copy_jbytes(env, jpk, &pk_len);
  if ((sig_len > 0 && !sig) || (msg_len > 0 && !msg) || pk_len == 0 || !pk) {
    goto done;
  }

  key = import_evp_key(variant->ossl_name, pk, pk_len, 0);
  mdctx = EVP_MD_CTX_new();
  const uint8_t *msg_ptr = msg_len > 0 ? msg : kEmptyBytes;
  const uint8_t *sig_ptr = sig_len > 0 ? sig : kEmptyBytes;
  if (key && mdctx &&
      EVP_DigestVerifyInit(mdctx, NULL, NULL, NULL, key) > 0 &&
      EVP_DigestVerify(mdctx, sig_ptr, sig_len, msg_ptr, msg_len) == 1) {
    ok = JNI_TRUE;
  }

done:
  free(sig);
  free(msg);
  free(pk);
  EVP_MD_CTX_free(mdctx);
  EVP_PKEY_free(key);
  return ok;
}

JNIEXPORT jobjectArray JNICALL
Java_com_mobile_ebppq_EbpNativePqModule_nativeSlhDsaKeygen(
    JNIEnv *env,
    jobject thiz,
    jstring jvariant,
    jbyteArray jseed) {
  (void)thiz;
  const pq_variant_t *v = find_variant(
      env, jvariant, kSlhDsaVariants, sizeof(kSlhDsaVariants) / sizeof(kSlhDsaVariants[0]));
  if (!v) {
    throw_illegal_arg(env, "Unsupported SLH-DSA variant");
    return NULL;
  }
  return evp_keygen_pair(env, v, jseed);
}

JNIEXPORT jbyteArray JNICALL
Java_com_mobile_ebppq_EbpNativePqModule_nativeSlhDsaSign(
    JNIEnv *env,
    jobject thiz,
    jstring jvariant,
    jbyteArray jmsg,
    jbyteArray jsk) {
  (void)thiz;
  const pq_variant_t *v = find_variant(
      env, jvariant, kSlhDsaVariants, sizeof(kSlhDsaVariants) / sizeof(kSlhDsaVariants[0]));
  if (!v) {
    throw_illegal_arg(env, "Unsupported SLH-DSA variant");
    return NULL;
  }
  return evp_sign_message(env, v, jmsg, jsk);
}

JNIEXPORT jboolean JNICALL
Java_com_mobile_ebppq_EbpNativePqModule_nativeSlhDsaVerify(
    JNIEnv *env,
    jobject thiz,
    jstring jvariant,
    jbyteArray jsig,
    jbyteArray jmsg,
    jbyteArray jpk) {
  (void)thiz;
  const pq_variant_t *v = find_variant(
      env, jvariant, kSlhDsaVariants, sizeof(kSlhDsaVariants) / sizeof(kSlhDsaVariants[0]));
  if (!v) {
    throw_illegal_arg(env, "Unsupported SLH-DSA variant");
    return JNI_FALSE;
  }
  return evp_verify_message(env, v, jsig, jmsg, jpk);
}

JNIEXPORT jobjectArray JNICALL
Java_com_mobile_ebppq_EbpNativePqModule_nativeMlDsaKeygen(
    JNIEnv *env,
    jobject thiz,
    jstring jvariant,
    jbyteArray jseed) {
  (void)thiz;
  const pq_variant_t *v = find_variant(
      env, jvariant, kMlDsaVariants, sizeof(kMlDsaVariants) / sizeof(kMlDsaVariants[0]));
  if (!v) {
    throw_illegal_arg(env, "Unsupported ML-DSA variant");
    return NULL;
  }
  return evp_keygen_pair(env, v, jseed);
}

JNIEXPORT jbyteArray JNICALL
Java_com_mobile_ebppq_EbpNativePqModule_nativeMlDsaSign(
    JNIEnv *env,
    jobject thiz,
    jstring jvariant,
    jbyteArray jmsg,
    jbyteArray jsk) {
  (void)thiz;
  const pq_variant_t *v = find_variant(
      env, jvariant, kMlDsaVariants, sizeof(kMlDsaVariants) / sizeof(kMlDsaVariants[0]));
  if (!v) {
    throw_illegal_arg(env, "Unsupported ML-DSA variant");
    return NULL;
  }
  return evp_sign_message(env, v, jmsg, jsk);
}

JNIEXPORT jboolean JNICALL
Java_com_mobile_ebppq_EbpNativePqModule_nativeMlDsaVerify(
    JNIEnv *env,
    jobject thiz,
    jstring jvariant,
    jbyteArray jsig,
    jbyteArray jmsg,
    jbyteArray jpk) {
  (void)thiz;
  const pq_variant_t *v = find_variant(
      env, jvariant, kMlDsaVariants, sizeof(kMlDsaVariants) / sizeof(kMlDsaVariants[0]));
  if (!v) {
    throw_illegal_arg(env, "Unsupported ML-DSA variant");
    return JNI_FALSE;
  }
  return evp_verify_message(env, v, jsig, jmsg, jpk);
}

JNIEXPORT jobjectArray JNICALL
Java_com_mobile_ebppq_EbpNativePqModule_nativeMlKemKeygen(
    JNIEnv *env,
    jobject thiz,
    jstring jvariant,
    jbyteArray jseed) {
  (void)thiz;
  const pq_variant_t *v = find_variant(
      env, jvariant, kMlKemVariants, sizeof(kMlKemVariants) / sizeof(kMlKemVariants[0]));
  if (!v) {
    throw_illegal_arg(env, "Unsupported ML-KEM variant");
    return NULL;
  }
  return evp_keygen_pair(env, v, jseed);
}

JNIEXPORT jobjectArray JNICALL
Java_com_mobile_ebppq_EbpNativePqModule_nativeMlKemEncapsulate(
    JNIEnv *env,
    jobject thiz,
    jstring jvariant,
    jbyteArray jpk) {
  (void)thiz;
  const pq_variant_t *v = find_variant(
      env, jvariant, kMlKemVariants, sizeof(kMlKemVariants) / sizeof(kMlKemVariants[0]));
  if (!v) {
    throw_illegal_arg(env, "Unsupported ML-KEM variant");
    return NULL;
  }
  EVP_PKEY *key = NULL;
  EVP_PKEY_CTX *ctx = NULL;
  uint8_t *pk = NULL;
  size_t pk_len = 0;
  uint8_t *ct = NULL;
  size_t ct_len = 0;
  uint8_t secret[32];
  size_t secret_len = sizeof(secret);
  jobjectArray result = NULL;

  ERR_clear_error();

  if (jpk == NULL) {
    throw_illegal_arg(env, "Public key is required");
    goto done;
  }
  pk = copy_jbytes(env, jpk, &pk_len);
  if (pk_len == 0 || !pk) {
    throw_illegal_arg(env, "Invalid ML-KEM public key");
    goto done;
  }
  key = import_evp_key(v->ossl_name, pk, pk_len, 0);
  if (!key) {
    throw_illegal_arg(env, "Invalid ML-KEM public key");
    goto done;
  }
  ctx = EVP_PKEY_CTX_new_from_pkey(NULL, key, NULL);
  if (!ctx ||
      EVP_PKEY_encapsulate_init(ctx, NULL) <= 0 ||
      EVP_PKEY_encapsulate(ctx, NULL, &ct_len, NULL, &secret_len) <= 0 ||
      secret_len != sizeof(secret)) {
    throw_runtime(env, "ML-KEM encapsulate init failed");
    goto done;
  }
  ct = (uint8_t *)malloc(ct_len);
  if (!ct ||
      EVP_PKEY_encapsulate(ctx, ct, &ct_len, secret, &secret_len) <= 0 ||
      secret_len != sizeof(secret)) {
    throw_runtime(env, "ML-KEM encapsulation failed");
    goto done;
  }
  result = make_pair(env, ct, ct_len, secret, secret_len);

done:
  OPENSSL_cleanse(secret, sizeof(secret));
  free(ct);
  free(pk);
  EVP_PKEY_CTX_free(ctx);
  EVP_PKEY_free(key);
  return result;
}

JNIEXPORT jbyteArray JNICALL
Java_com_mobile_ebppq_EbpNativePqModule_nativeMlKemDecapsulate(
    JNIEnv *env,
    jobject thiz,
    jstring jvariant,
    jbyteArray jct,
    jbyteArray jsk) {
  (void)thiz;
  const pq_variant_t *v = find_variant(
      env, jvariant, kMlKemVariants, sizeof(kMlKemVariants) / sizeof(kMlKemVariants[0]));
  if (!v) {
    throw_illegal_arg(env, "Unsupported ML-KEM variant");
    return NULL;
  }
  EVP_PKEY *key = NULL;
  EVP_PKEY_CTX *ctx = NULL;
  uint8_t *ct = NULL;
  size_t ct_len = 0;
  uint8_t *sk = NULL;
  size_t sk_len = 0;
  uint8_t secret[32];
  size_t secret_len = sizeof(secret);
  jbyteArray result = NULL;

  ERR_clear_error();

  if (jct == NULL || jsk == NULL) {
    throw_illegal_arg(env, "Ciphertext and secret key are required");
    goto done;
  }
  ct = copy_jbytes(env, jct, &ct_len);
  sk = copy_jbytes(env, jsk, &sk_len);
  if (ct_len == 0 || !ct || sk_len == 0 || !sk) {
    throw_illegal_arg(env, "Invalid ML-KEM ciphertext or secret key");
    goto done;
  }
  key = import_evp_key(v->ossl_name, sk, sk_len, 1);
  if (!key) {
    throw_illegal_arg(env, "Invalid ML-KEM secret key");
    goto done;
  }
  ctx = EVP_PKEY_CTX_new_from_pkey(NULL, key, NULL);
  if (!ctx ||
      EVP_PKEY_decapsulate_init(ctx, NULL) <= 0 ||
      EVP_PKEY_decapsulate(ctx, secret, &secret_len, ct, ct_len) <= 0 ||
      secret_len != sizeof(secret)) {
    throw_runtime(env, "ML-KEM decapsulation failed");
    goto done;
  }
  result = make_byte_array(env, secret, secret_len);

done:
  OPENSSL_cleanse(secret, sizeof(secret));
  if (sk) {
    OPENSSL_cleanse(sk, sk_len);
    free(sk);
  }
  free(ct);
  EVP_PKEY_CTX_free(ctx);
  EVP_PKEY_free(key);
  return result;
}

JNIEXPORT jobjectArray JNICALL
Java_com_mobile_ebppq_EbpNativePqModule_nativeFrodo1344Keygen(
    JNIEnv *env,
    jobject thiz,
    jbyteArray jseed) {
  (void)thiz;
  uint8_t randomness[FRODOKEM_KEYGEN_RANDOMNESS];
  uint8_t *pk = NULL;
  uint8_t *sk = NULL;
  jobjectArray result = NULL;

  if (jseed != NULL) {
    jsize len = (*env)->GetArrayLength(env, jseed);
    if (len != FRODOKEM_KEYGEN_RANDOMNESS) {
      throw_illegal_arg(env, "Invalid FrodoKEM key generation seed length");
      return NULL;
    }
    (*env)->GetByteArrayRegion(env, jseed, 0, len, (jbyte *)randomness);
  } else if (RAND_bytes_ex(NULL, randomness, sizeof(randomness), 0) != 1) {
    throw_runtime(env, "Failed to generate FrodoKEM randomness");
    return NULL;
  }

  pk = (uint8_t *)malloc(FRODOKEM_PUBLICKEYBYTES);
  sk = (uint8_t *)malloc(FRODOKEM_SECRETKEYBYTES);
  if (!pk || !sk) {
    throw_runtime(env, "Out of memory");
    goto done;
  }
  if (ebp_frodo1344_keypair(pk, sk, randomness) != 0) {
    throw_runtime(env, "FrodoKEM key generation failed");
    goto done;
  }
  result = make_pair(env, pk, FRODOKEM_PUBLICKEYBYTES, sk, FRODOKEM_SECRETKEYBYTES);

done:
  OPENSSL_cleanse(randomness, sizeof(randomness));
  if (sk) {
    OPENSSL_cleanse(sk, FRODOKEM_SECRETKEYBYTES);
    free(sk);
  }
  free(pk);
  return result;
}

JNIEXPORT jobjectArray JNICALL
Java_com_mobile_ebppq_EbpNativePqModule_nativeFrodo1344Encapsulate(
    JNIEnv *env,
    jobject thiz,
    jbyteArray jpk,
    jbyteArray jseed) {
  (void)thiz;
  uint8_t randomness[FRODOKEM_ENCAP_RANDOMNESS];
  uint8_t *pk = NULL;
  size_t pk_len = 0;
  uint8_t *ct = NULL;
  uint8_t ss[FRODOKEM_BYTES];
  jobjectArray result = NULL;

  if (jpk == NULL || (*env)->GetArrayLength(env, jpk) != FRODOKEM_PUBLICKEYBYTES) {
    throw_illegal_arg(env, "Invalid FrodoKEM public key length");
    return NULL;
  }
  if (jseed != NULL) {
    jsize len = (*env)->GetArrayLength(env, jseed);
    if (len != FRODOKEM_ENCAP_RANDOMNESS) {
      throw_illegal_arg(env, "Invalid FrodoKEM encapsulation randomness length");
      return NULL;
    }
    (*env)->GetByteArrayRegion(env, jseed, 0, len, (jbyte *)randomness);
  } else if (RAND_bytes_ex(NULL, randomness, sizeof(randomness), 0) != 1) {
    throw_runtime(env, "Failed to generate FrodoKEM randomness");
    return NULL;
  }

  pk = copy_jbytes(env, jpk, &pk_len);
  ct = (uint8_t *)malloc(FRODOKEM_CIPHERTEXTBYTES);
  if (!pk || !ct) {
    throw_runtime(env, "Out of memory");
    goto done;
  }
  if (ebp_frodo1344_encaps(ct, ss, pk, randomness) != 0) {
    throw_runtime(env, "FrodoKEM encapsulation failed");
    goto done;
  }
  result = make_pair(env, ct, FRODOKEM_CIPHERTEXTBYTES, ss, FRODOKEM_BYTES);

done:
  OPENSSL_cleanse(randomness, sizeof(randomness));
  OPENSSL_cleanse(ss, sizeof(ss));
  free(ct);
  free(pk);
  return result;
}

JNIEXPORT jbyteArray JNICALL
Java_com_mobile_ebppq_EbpNativePqModule_nativeFrodo1344Decapsulate(
    JNIEnv *env,
    jobject thiz,
    jbyteArray jct,
    jbyteArray jsk) {
  (void)thiz;
  uint8_t *ct = NULL;
  size_t ct_len = 0;
  uint8_t *sk = NULL;
  size_t sk_len = 0;
  uint8_t ss[FRODOKEM_BYTES];
  jbyteArray result = NULL;

  if (jct == NULL || jsk == NULL ||
      (*env)->GetArrayLength(env, jct) != FRODOKEM_CIPHERTEXTBYTES ||
      (*env)->GetArrayLength(env, jsk) != FRODOKEM_SECRETKEYBYTES) {
    throw_illegal_arg(env, "Invalid FrodoKEM ciphertext or secret key length");
    return NULL;
  }

  ct = copy_jbytes(env, jct, &ct_len);
  sk = copy_jbytes(env, jsk, &sk_len);
  if (!ct || !sk) {
    throw_runtime(env, "Out of memory");
    goto done;
  }
  if (ebp_frodo1344_decaps(ss, ct, sk) != 0) {
    throw_runtime(env, "FrodoKEM decapsulation failed");
    goto done;
  }
  result = make_byte_array(env, ss, FRODOKEM_BYTES);

done:
  OPENSSL_cleanse(ss, sizeof(ss));
  if (sk) {
    OPENSSL_cleanse(sk, sk_len);
    free(sk);
  }
  free(ct);
  return result;
}
