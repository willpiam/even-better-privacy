#include "ebp_core.h"
#include <limits.h>
#include <stdlib.h>
#include <string.h>
#ifndef EBP_OPENSSL_ARGON2
#include <argon2.h>
#endif
#include <openssl/core_names.h>
#include <openssl/crypto.h>
#include <openssl/evp.h>
#include <openssl/kdf.h>
#include <openssl/params.h>
#include <openssl/rand.h>

#if OPENSSL_VERSION_NUMBER < 0x30500000L
#error "EBP requires OpenSSL 3.5 or newer"
#endif

void ebp_free(void *p) { free(p); }
const char *ebp_openssl_version(void) { return OpenSSL_version(OPENSSL_VERSION); }
int ebp_random_hex(size_t byte_len, uint8_t **out, size_t *out_len) {
    uint8_t *random=NULL; int ok=0;
    if (!out || !out_len) return 0;
    *out=NULL; *out_len=0;
    if (byte_len>65536 || !(random=malloc(byte_len?byte_len:1))) return 0;
    if ((!byte_len || RAND_bytes(random,(int)byte_len)==1) && ebp_hex_encode(random,byte_len,out,out_len)) ok=1;
    ebp_secure_free(random,byte_len); return ok;
}
int ebp_derive_storage_key(const uint8_t *password, size_t password_len,
                           const uint8_t salt[16], uint8_t out[32]) {
    if ((!password && password_len) || !salt || !out) return 0;
#ifdef EBP_OPENSSL_ARGON2
    {
        EVP_KDF *kdf = EVP_KDF_fetch(NULL, "ARGON2ID", NULL);
        EVP_KDF_CTX *ctx = kdf ? EVP_KDF_CTX_new(kdf) : NULL;
        uint32_t iter = 3, memcost = 65536, lanes = 1, threads = 1, version = 0x13;
        static const uint8_t empty = 0;
        OSSL_PARAM params[] = {
            OSSL_PARAM_octet_string(OSSL_KDF_PARAM_PASSWORD, (void *)(password_len ? password : &empty), password_len),
            OSSL_PARAM_octet_string(OSSL_KDF_PARAM_SALT, (void *)salt, 16),
            OSSL_PARAM_uint32(OSSL_KDF_PARAM_ITER, &iter),
            OSSL_PARAM_uint32(OSSL_KDF_PARAM_ARGON2_MEMCOST, &memcost),
            OSSL_PARAM_uint32(OSSL_KDF_PARAM_ARGON2_LANES, &lanes),
            OSSL_PARAM_uint32(OSSL_KDF_PARAM_THREADS, &threads),
            OSSL_PARAM_uint32(OSSL_KDF_PARAM_ARGON2_VERSION, &version),
            OSSL_PARAM_END
        };
        int ok = ctx && EVP_KDF_derive(ctx, out, 32, params) == 1;
        EVP_KDF_CTX_free(ctx); EVP_KDF_free(kdf);
        if (!ok) { OPENSSL_cleanse(out, 32); return 0; }
    }
#else
    if (argon2id_hash_raw(3, 65536, 1, password, password_len, salt, 16, out, 32) != ARGON2_OK) {
        OPENSSL_cleanse(out, 32); return 0;
    }
#endif
    return 1;
}
int ebp_sha256(const uint8_t *data, size_t len, uint8_t out[32]) {
    unsigned int n = 0;
    if ((!data && len) || !out) return 0;
    return EVP_Digest(data, len, out, &n, EVP_sha256(), NULL) == 1 && n == 32;
}
int ebp_aes_encrypt(const uint8_t key[32], const uint8_t salt[16],
                    const uint8_t *plain, size_t len, const uint8_t *aad, size_t aad_len,
                    uint8_t **out, size_t *out_len) {
    EVP_CIPHER_CTX *ctx = NULL;
    uint8_t *buf = NULL;
    int n = 0, written = 0, ok = 0;
    if (!out || !out_len) return 0;
    *out = NULL; *out_len = 0;
    if (!key || !salt || (!plain && len) || (!aad && aad_len) || len > INT_MAX || aad_len > INT_MAX || len > SIZE_MAX - 45) return 0;
    buf = malloc(len + 45);
    ctx = EVP_CIPHER_CTX_new();
    if (!buf || !ctx) goto end;
    buf[0] = 4; memcpy(buf + 1, salt, 16);
    if (RAND_bytes(buf + 17, 12) != 1 ||
        EVP_EncryptInit_ex(ctx, EVP_aes_256_gcm(), NULL, key, buf + 17) != 1 ||
        (aad_len && EVP_EncryptUpdate(ctx, NULL, &n, aad, (int)aad_len) != 1) ||
        (len && EVP_EncryptUpdate(ctx, buf + 29, &written, plain, (int)len) != 1) ||
        EVP_EncryptFinal_ex(ctx, buf + 29 + written, &n) != 1 ||
        EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_GET_TAG, 16, buf + 29 + len) != 1) goto end;
    *out = buf; *out_len = len + 45; buf = NULL; ok = 1;
end:
    EVP_CIPHER_CTX_free(ctx); free(buf); return ok;
}
int ebp_aes_decrypt(const uint8_t key[32], const uint8_t *blob, size_t len,
                    const uint8_t *aad, size_t aad_len, uint8_t **out, size_t *out_len) {
    EVP_CIPHER_CTX *ctx = NULL;
    uint8_t *buf = NULL;
    size_t clen;
    int n = 0, written = 0, ok = 0;
    if (!out || !out_len) return 0;
    *out = NULL; *out_len = 0;
    if (!key || !blob || (!aad && aad_len) || len < 45 || blob[0] != 4 || aad_len > INT_MAX) return 0;
    clen = len - 45;
    if (clen > INT_MAX) return 0;
    buf = malloc(clen ? clen : 1); ctx = EVP_CIPHER_CTX_new();
    if (!buf || !ctx) goto end;
    if (EVP_DecryptInit_ex(ctx, EVP_aes_256_gcm(), NULL, key, blob + 17) != 1 ||
        (aad_len && EVP_DecryptUpdate(ctx, NULL, &n, aad, (int)aad_len) != 1) ||
        (clen && EVP_DecryptUpdate(ctx, buf, &written, blob + 29, (int)clen) != 1) ||
        EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_TAG, 16, (void *)(blob + len - 16)) != 1 ||
        EVP_DecryptFinal_ex(ctx, buf + written, &n) != 1) goto end;
    *out = buf; *out_len = clen; buf = NULL; ok = 1;
end:
    EVP_CIPHER_CTX_free(ctx);
    if (buf) { OPENSSL_cleanse(buf, clen); free(buf); }
    return ok;
}
