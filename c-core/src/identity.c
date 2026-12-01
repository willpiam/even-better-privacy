#include "ebp_core.h"
#include "json_compat.h"
#include "jcs.h"
#include <jansson.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <openssl/crypto.h>
#include <openssl/evp.h>
#include <openssl/rand.h>

#define PROTOCOL_VERSION "0.1.1"
static const uint8_t identity_aad[] = "ebp:identity-storage:v2";
/* v3 binds the complete canonical public snapshot; v2 remains readable for migration. */
static uint8_t *storage_aad(const json_t *pub, int version, size_t *len) {
    static const char prefix[] = "ebp:identity-storage:v3:";
    char *canonical = NULL; uint8_t *out = NULL; size_t n;
    *len = 0;
    if (version == 2) {
        *len = sizeof(identity_aad)-1;
        out = malloc(*len);
        if (out) memcpy(out,identity_aad,*len);
        return out;
    }
    canonical = ebp_jcs_dump(pub);
    if (!canonical) return NULL;
    n = strlen(canonical);
    if (n <= SIZE_MAX-(sizeof(prefix)-1)) {
        *len = sizeof(prefix)-1+n;
        out = malloc(*len);
        if (out) { memcpy(out,prefix,sizeof(prefix)-1); memcpy(out+sizeof(prefix)-1,canonical,n); }
    }
    free(canonical); return out;
}
struct ebp_identity {
    int sphincs;
    int sign_algorithm, kem_algorithm;
    uint8_t *sign_pub, *sign_priv, *kem_pub, *kem_priv;
    size_t sign_pub_len, sign_priv_len, kem_pub_len, kem_priv_len;
    json_t *public_data;
};
void ebp_identity_free(ebp_identity *id) {
    if (!id) return;
    free(id->sign_pub); free(id->kem_pub);
    ebp_secure_free(id->sign_priv, id->sign_priv_len);
    ebp_secure_free(id->kem_priv, id->kem_priv_len);
    json_decref(id->public_data); OPENSSL_cleanse(id, sizeof(*id)); free(id);
}
int ebp_identity_is_private(const ebp_identity *id) { return id && id->sign_priv && id->kem_priv; }
static const char *kem_type(int algorithm) {
    if (algorithm == EBP_HQC_5_V5_1) return "hqc";
    if (algorithm == EBP_FRODOKEM_1344_SHAKE) return "frodokem";
    return "kyber";
}
static int sign_alg(int sphincs) { return sphincs ? EBP_SLH_DSA_SHA2_256S : EBP_ML_DSA_87; }
typedef struct { int algorithm; const char *name; size_t public_len; int sphincs; } identity_variant;
static const identity_variant *identity_variant_info(int algorithm) {
    static const identity_variant variants[] = {
        {EBP_ML_DSA_44,"ml_dsa44",1312,0}, {EBP_ML_DSA_65,"ml_dsa65",1952,0}, {EBP_ML_DSA_87,"ml_dsa87",2592,0},
        {EBP_SLH_DSA_SHA2_128F,"slh_dsa_sha2_128f",32,1}, {EBP_SLH_DSA_SHA2_128S,"slh_dsa_sha2_128s",32,1},
        {EBP_SLH_DSA_SHA2_192F,"slh_dsa_sha2_192f",48,1}, {EBP_SLH_DSA_SHA2_192S,"slh_dsa_sha2_192s",48,1},
        {EBP_SLH_DSA_SHA2_256F,"slh_dsa_sha2_256f",64,1}, {EBP_SLH_DSA_SHA2_256S,"slh_dsa_sha2_256s",64,1},
        {EBP_SLH_DSA_SHAKE_128F,"slh_dsa_shake_128f",32,1}, {EBP_SLH_DSA_SHAKE_128S,"slh_dsa_shake_128s",32,1},
        {EBP_SLH_DSA_SHAKE_192F,"slh_dsa_shake_192f",48,1}, {EBP_SLH_DSA_SHAKE_192S,"slh_dsa_shake_192s",48,1},
        {EBP_SLH_DSA_SHAKE_256F,"slh_dsa_shake_256f",64,1}, {EBP_SLH_DSA_SHAKE_256S,"slh_dsa_shake_256s",64,1},
        {EBP_ML_KEM_512,"ml_kem512",800,-1}, {EBP_ML_KEM_768,"ml_kem768",1184,-1}, {EBP_ML_KEM_1024,"ml_kem1024",1568,-1},
        {EBP_HQC_5_V5_1,"hqc_5_v5_1",EBP_HQC_5_PUBLIC_KEY_LENGTH,-1},
        {EBP_FRODOKEM_1344_SHAKE,"frodokem_1344_shake",EBP_FRODOKEM_PUBLIC_KEY_LENGTH,-1}
    };
    for (size_t i=0; i<sizeof(variants)/sizeof(variants[0]); i++) if (variants[i].algorithm==algorithm) return &variants[i];
    return NULL;
}
static const identity_variant *identity_variant_by_name(const char *name, int sphincs) {
    for (int i=EBP_ML_DSA_87; i<=EBP_FRODOKEM_1344_SHAKE; i++) {
        const identity_variant *v=identity_variant_info(i);
        if (v && v->sphincs==sphincs && name && strcmp(v->name,name)==0) return v;
    }
    return NULL;
}
static size_t identity_kem_ciphertext_len(int algorithm) {
    if (algorithm == EBP_HQC_5_V5_1) return EBP_HQC_5_CIPHERTEXT_LENGTH;
    if (algorithm == EBP_FRODOKEM_1344_SHAKE) return EBP_FRODOKEM_CIPHERTEXT_LENGTH;
    return algorithm==EBP_ML_KEM_512?768u:algorithm==EBP_ML_KEM_768?1088u:algorithm==EBP_ML_KEM_1024?1568u:0;
}
static const char *strfield(const json_t *obj, const char *key) {
    const json_t *value = json_is_object(obj) ? json_object_get(obj,key) : NULL;
    const char *text = json_string_value(value);
    return text && strlen(text) == json_string_length(value) ? text : NULL;
}
static int equals(const char *a, const char *b) { return a && b && strcmp(a, b) == 0; }
static char *b64encode(const uint8_t *data, size_t len) {
    size_t n; char *out;
    if (!data || len > (size_t)(INT_MAX / 4) * 3) return NULL;
    n = 4 * ((len + 2) / 3); out = malloc(n + 1);
    if (!out) return NULL;
    if (EVP_EncodeBlock((uint8_t *)out, data, (int)len) != (int)n) { free(out); return NULL; }
    return out;
}
static int b64decode(const char *str, uint8_t **out, size_t *len) {
    size_t n, pad = 0; uint8_t *buf = NULL; char *encoded = NULL; int actual, ok = 0;
    if (!str || !out || !len) return 0;
    *out = NULL; *len = 0; n = strlen(str);
    if (!n || n % 4 || n > INT_MAX) return 0;
    if (str[n-1] == '=') pad++;
    if (n > 1 && str[n-2] == '=') pad++;
    buf = malloc(n / 4 * 3); if (!buf) return 0;
    actual = EVP_DecodeBlock(buf, (const uint8_t *)str, (int)n);
    if (actual < 0 || (size_t)actual < pad) goto done;
    *len = (size_t)actual - pad;
    encoded = b64encode(buf, *len);
    if (!equals(encoded, str)) goto done;
    *out = buf; buf = NULL; ok = 1;
done:
    free(encoded); ebp_secure_free(buf, n / 4 * 3); if (!ok) *len = 0; return ok;
}
static char *hexencode(const uint8_t *data, size_t len) {
    static const char alphabet[] = "0123456789abcdef"; char *out;
    if (!data || len > (SIZE_MAX-1)/2) return NULL;
    out = malloc(len*2+1); if (!out) return NULL;
    for (size_t i=0; i<len; i++) { out[i*2]=alphabet[data[i]>>4]; out[i*2+1]=alphabet[data[i]&15]; }
    out[len*2]='\0'; return out;
}
static int hexval(char c) {
    if (c >= '0' && c <= '9') return c-'0';
    if (c >= 'a' && c <= 'f') return c-'a'+10;
    if (c >= 'A' && c <= 'F') return c-'A'+10;
    return -1;
}
static int hexdecode(const char *str, uint8_t **out, size_t *len) {
    size_t n; uint8_t *buf;
    if (!str || !out || !len) return 0;
    *out = NULL; *len = 0; n = strlen(str);
    if (!n || n%2) return 0;
    buf = malloc(n/2); if (!buf) return 0;
    for (size_t i=0; i<n/2; i++) {
        int hi=hexval(str[2*i]), lo=hexval(str[2*i+1]);
        if (hi < 0 || lo < 0) { ebp_secure_free(buf, n/2); return 0; }
        buf[i]=(uint8_t)((hi<<4)|lo);
    }
    *out=buf; *len=n/2; return 1;
}
static void wipe_json_strings(json_t *value) {
    if (json_is_string(value)) {
        const char *str=json_string_value(value);
        if (str) OPENSSL_cleanse((void *)str, json_string_length(value));
    } else if (json_is_object(value)) {
        const char *key; json_t *child;
        json_object_foreach(value, key, child) { (void)key; wipe_json_strings(child); }
    } else if (json_is_array(value)) {
        size_t i; json_t *child;
        json_array_foreach(value, i, child) wipe_json_strings(child);
    }
}
static int dump_json(json_t *obj, uint8_t **out, size_t *out_len) {
    char *encoded;
    if (!out || !out_len) return 0;
    *out=NULL; *out_len=0; encoded=json_dumps(obj, JSON_COMPACT | JSON_ENSURE_ASCII);
    if (!encoded) return 0;
    *out=(uint8_t *)encoded; *out_len=strlen(encoded); return 1;
}
static int resolve_public_leaf(const json_t *pub, const char *key_name, const char *hash_name, int base64,
                               size_t expected_len, uint8_t **key, size_t *key_len, uint8_t leaf[32]) {
    const char *key_text=strfield(pub,key_name), *hash_text=strfield(pub,hash_name);
    uint8_t *hash=NULL; size_t hash_len=0; int ok=0;
    if ((json_object_get(pub,key_name) && !key_text) || (json_object_get(pub,hash_name) && !hash_text)) return 0;
    if (key_text && *key_text) {
        if (!(base64?b64decode(key_text,key,key_len):hexdecode(key_text,key,key_len)) ||
            *key_len!=expected_len || !ebp_sha256(*key,*key_len,leaf)) goto done;
    }
    if (hash_text && *hash_text) {
        if (!hexdecode(hash_text,&hash,&hash_len) || hash_len!=32) goto done;
        if (*key && CRYPTO_memcmp(leaf,hash,32)!=0) goto done;
        if (!*key) memcpy(leaf,hash,32);
    } else if (!*key) goto done;
    ok=1;
done:
    free(hash); return ok;
}
static int validate_public(ebp_identity *id) {
    json_t *pub=id->public_data, *sign_details, *kem_details;
    const identity_variant *sign_variant,*kem_variant;
    const char *profile, *fp; uint8_t signing_leaf[32],encryption_leaf[32]; char computed[EBP_FINGERPRINT_BUFFER_SIZE];
    if (!json_is_object(pub)) return 0;
    profile=strfield(pub,"signingKeyType");
    if (equals(profile,"dilithium")) id->sphincs=0;
    else if (equals(profile,"sphincs")) id->sphincs=1;
    else return 0;
    sign_details=json_object_get(pub,"signingKeyDetails"); kem_details=json_object_get(pub,"encryptionKeyDetails");
    sign_variant=identity_variant_by_name(strfield(sign_details,"variant"),id->sphincs);
    kem_variant=identity_variant_by_name(strfield(kem_details,"variant"),-1);
    fp=strfield(pub,"fingerprint");
    if (!sign_variant || !kem_variant ||
        !equals(strfield(pub,"encryptionKeyType"),kem_type(kem_variant->algorithm)) ||
        !resolve_public_leaf(pub,"signingKey","signingKeyHash",1,sign_variant->public_len,&id->sign_pub,&id->sign_pub_len,signing_leaf) ||
        !resolve_public_leaf(pub,"encryptionKey","encryptionKeyHash",0,kem_variant->public_len,&id->kem_pub,&id->kem_pub_len,encryption_leaf) ||
        (!id->sign_pub && !id->kem_pub) ||
        (kem_variant->algorithm == EBP_HQC_5_V5_1 && id->kem_pub && (id->kem_pub[id->kem_pub_len-1] & 0xe0u)) ||
        !ebp_identity_fingerprint_from_leaves_variant(id->sphincs,kem_variant->algorithm,signing_leaf,encryption_leaf,computed) ||
        !equals(fp,computed)) return 0;
    id->sign_algorithm=sign_variant->algorithm; id->kem_algorithm=kem_variant->algorithm; return 1;
}
int ebp_identity_from_public_json(const uint8_t *data, size_t len, ebp_identity **out) {
    json_error_t error; json_t *obj=NULL,*version; ebp_identity *id=NULL; int ok=0;
    if (!out) return 0;
    *out=NULL;
    if (!data || !len) return 0;
    obj=json_loadb((const char *)data,len,JSON_REJECT_DUPLICATES|JSON_ALLOW_NUL,&error);
    if (!json_is_object(obj)) goto done;
    version=json_object_get(obj,"version");
    if (version && (!ebp_json_is_safe_integer(version) || ebp_json_safe_integer(version)!=1)) goto done;
    id=calloc(1,sizeof(*id)); if (!id) goto done;
    id->public_data=obj; obj=NULL;
    if (!validate_public(id)) goto done;
    *out=id; id=NULL; ok=1;
done:
    json_decref(obj); ebp_identity_free(id); return ok;
}
int ebp_identity_from_embedded_json(const uint8_t *data, size_t len, const char *expected, ebp_identity **out) {
    json_error_t error; json_t *obj=NULL,*sign_details,*kem_details; ebp_identity *id=NULL;
    const char *key, *enc_type; void *iter, *next;
    uint8_t *sign=NULL,*kem=NULL; size_t sign_len=0,kem_len=0;
    char fingerprint[EBP_FINGERPRINT_BUFFER_SIZE]; int sphincs,kem_algorithm,ok=0;
    if (!out) return 0;
    *out=NULL;
    if (!data || !len || !(obj=json_loadb((const char *)data,len,JSON_REJECT_DUPLICATES|JSON_ALLOW_NUL,&error)) || !json_is_object(obj)) goto done;
    enc_type = strfield(obj,"encryptionKeyType");
    kem_algorithm = EBP_ML_KEM_1024;
    if (equals(enc_type,"hqc")) kem_algorithm = EBP_HQC_5_V5_1;
    if (equals(enc_type,"frodokem")) kem_algorithm = EBP_FRODOKEM_1344_SHAKE;
    if ((json_object_get(obj,"signingKeyType") && !equals(strfield(obj,"signingKeyType"),"dilithium") && !equals(strfield(obj,"signingKeyType"),"sphincs")) ||
        (json_object_get(obj,"encryptionKeyType") && !equals(enc_type,kem_type(kem_algorithm))) ||
        (json_object_get(obj,"fingerprint") && !strfield(obj,"fingerprint"))) goto done;
    sphincs=equals(strfield(obj,"signingKeyType"),"sphincs");
    if (!b64decode(strfield(obj,"signingKey"),&sign,&sign_len) || !hexdecode(strfield(obj,"encryptionKey"),&kem,&kem_len) ||
        !ebp_identity_fingerprint_variant(sphincs,kem_algorithm,sign,sign_len,kem,kem_len,fingerprint) || (expected && strcmp(expected,fingerprint)!=0) ||
        (strfield(obj,"fingerprint") && *strfield(obj,"fingerprint") && strcmp(strfield(obj,"fingerprint"),fingerprint)!=0)) goto done;
    sign_details=json_object_get(obj,"signingKeyDetails"); kem_details=json_object_get(obj,"encryptionKeyDetails");
    if ((!sign_details || json_is_null(sign_details)) && json_object_set_new(obj,"signingKeyDetails",json_pack("{s:s}","variant",sphincs?"slh_dsa_sha2_256s":"ml_dsa87"))!=0) goto done;
    if (!kem_details || json_is_null(kem_details)) {
        if (kem_algorithm != EBP_ML_KEM_1024 ||
            json_object_set_new(obj,"encryptionKeyDetails",json_pack("{s:s}","variant","ml_kem1024"))!=0) goto done;
    }
    if (json_object_set_new(obj,"fingerprint",json_string(fingerprint))!=0 ||
        json_object_set_new(obj,"signingKeyType",json_string(sphincs?"sphincs":"dilithium"))!=0 ||
        json_object_set_new(obj,"encryptionKeyType",json_string(kem_type(kem_algorithm)))!=0) goto done;
    if ((!json_object_get(obj,"details") || json_is_null(json_object_get(obj,"details"))) && json_object_set_new(obj,"details",json_object())!=0) goto done;
    if ((!json_object_get(obj,"detailsMeta") || json_is_null(json_object_get(obj,"detailsMeta"))) && json_object_set_new(obj,"detailsMeta",json_object())!=0) goto done;
    iter=json_object_iter(obj);
    while (iter) {
        next=json_object_iter_next(obj,iter); key=json_object_iter_key(iter);
        if (strcmp(key,"fingerprint") && strcmp(key,"signingKeyType") && strcmp(key,"encryptionKeyType") &&
            strcmp(key,"signingKey") && strcmp(key,"encryptionKey") && strcmp(key,"signingKeyDetails") &&
            strcmp(key,"encryptionKeyDetails") && strcmp(key,"details") && strcmp(key,"detailsMeta")) {
            if (json_object_del(obj,key)!=0) goto done;
        }
        iter=next;
    }
    id=calloc(1,sizeof(*id)); if (!id) goto done;
    id->public_data=obj; obj=NULL;
    if (!validate_public(id)) goto done;
    *out=id; id=NULL; ok=1;
done:
    free(sign); free(kem); json_decref(obj); ebp_identity_free(id); return ok;
}
static int equal_key(const uint8_t *a, size_t alen, const uint8_t *b, size_t blen) {
    return a && b && alen == blen && CRYPTO_memcmp(a,b,alen) == 0;
}
int ebp_identity_create_variants(int signing_algorithm, int kem_algorithm, const uint8_t *sign_seed, size_t sign_len,
                                 const uint8_t *kem_seed, size_t kem_len, ebp_identity **out) {
    ebp_identity *id=NULL; char fingerprint[EBP_FINGERPRINT_BUFFER_SIZE], *sign=NULL, *kem=NULL; int ok=0;
    const identity_variant *sv=identity_variant_info(signing_algorithm),*kv=identity_variant_info(kem_algorithm);
    if (!out) return 0;
    *out=NULL;
    if (!sv || sv->sphincs<0 || !kv || kv->sphincs!=-1) return 0;
    id=calloc(1,sizeof(*id)); if (!id) return 0;
    id->sphincs=sv->sphincs; id->sign_algorithm=signing_algorithm; id->kem_algorithm=kem_algorithm;
    if (!ebp_pq_keygen(signing_algorithm,sign_seed,sign_len,&id->sign_pub,&id->sign_pub_len,&id->sign_priv,&id->sign_priv_len) ||
        !ebp_pq_keygen(kem_algorithm,kem_seed,kem_len,&id->kem_pub,&id->kem_pub_len,&id->kem_priv,&id->kem_priv_len) ||
        !ebp_identity_fingerprint_variant(id->sphincs,kem_algorithm,id->sign_pub,id->sign_pub_len,id->kem_pub,id->kem_pub_len,fingerprint)) goto done;
    sign=b64encode(id->sign_pub,id->sign_pub_len); kem=hexencode(id->kem_pub,id->kem_pub_len);
    if (!sign || !kem) goto done;
    id->public_data=json_pack("{s:s,s:s,s:s,s:s,s:s,s:{s:s},s:{s:s},s:{},s:i,s:s,s:{},s:i}",
        "fingerprint",fingerprint, "signingKeyType",id->sphincs?"sphincs":"dilithium", "encryptionKeyType",kem_type(id->kem_algorithm),
        "signingKey",sign, "encryptionKey",kem, "signingKeyDetails","variant",sv->name,
        "encryptionKeyDetails","variant",kv->name, "details", "detailsNonce",0,
        "protocolVersion",PROTOCOL_VERSION, "revokedDetails", "revocationNonce",0);
    if (!id->public_data) goto done;
    *out=id; id=NULL; ok=1;
done:
    free(sign); free(kem); ebp_identity_free(id); return ok;
}
int ebp_identity_create(int sphincs, ebp_identity **out) {
    if (sphincs!=0 && sphincs!=1) { if (out) *out=NULL; return 0; }
    return ebp_identity_create_variants(sign_alg(sphincs),EBP_ML_KEM_1024,NULL,0,NULL,0,out);
}
int ebp_identity_from_hd_node(const uint8_t node[64], const uint8_t *path, size_t path_len, ebp_identity **out) {
    static const struct { int algorithm; size_t seed_len; } kems[] = {
        {EBP_ML_KEM_1024, 64}, {EBP_HQC_5_V5_1, EBP_HQC_5_SEED_LENGTH},
        {EBP_FRODOKEM_1344_SHAKE, EBP_FRODOKEM_SEED_LENGTH}
    };
    ebp_hd_path parsed; ebp_identity *id=NULL; json_t *provenance=NULL;
    uint8_t sign_seed[96]={0}, kem_seed[EBP_FRODOKEM_SEED_LENGTH]={0}, *provenance_json=NULL;
    size_t provenance_len=0;
    int profile,sphincs,ok=0;
    if (!out) return 0;
    *out=NULL;
    if (!node || !ebp_hd_parse_path(path,path_len,&parsed)) return 0;
    profile=(int)parsed.indices[1];
    sphincs=profile & 1;
    size_t kem_index=(size_t)profile/2;
    if (!ebp_hd_identity_seeds_ex(node,profile,sign_seed,sphincs?96:32,kem_seed,sizeof(kem_seed)) ||
        !ebp_identity_create_variants(sign_alg(sphincs),kems[kem_index].algorithm,sign_seed,sphincs?96:32,
                                      kem_seed,kems[kem_index].seed_len,&id) ||
        !ebp_hd_provenance(path,path_len,&provenance_json,&provenance_len)) goto done;
    provenance=json_loadb((const char *)provenance_json,provenance_len,0,NULL);
    if (!provenance || json_object_set(id->public_data,"hdProvenance",provenance)!=0) goto done;
    *out=id; id=NULL; ok=1;
done:
    free(provenance_json); json_decref(provenance); ebp_identity_free(id);
    OPENSSL_cleanse(sign_seed,sizeof(sign_seed)); OPENSSL_cleanse(kem_seed,sizeof(kem_seed)); return ok;
}
int ebp_identity_from_hd_seed(const uint8_t *seed, size_t seed_len, int profile,
                              uint32_t account, int change, uint32_t index, ebp_identity **out) {
    uint8_t node[64]={0}, *path=NULL;
    size_t path_len=0;
    int derived_profile,ok=0;
    if (!out) return 0;
    *out=NULL;
    if (ebp_hd_format_path(profile,account,change,index,&path,&path_len) &&
        ebp_hd_derive_path(seed,seed_len,path,path_len,node,&derived_profile)) {
        ok=ebp_identity_from_hd_node(node,path,path_len,out);
    }
    free(path); OPENSSL_cleanse(node,sizeof(node)); return ok;
}
int ebp_identity_public_json(const ebp_identity *id, uint8_t **out, size_t *len) {
    if (!id || !id->public_data) return 0;
    return dump_json(id->public_data,out,len);
}
int ebp_identity_public_export(const ebp_identity *id, int include_signing, int include_encryption,
                               int include_details, uint8_t **out, size_t *len) {
    json_t *obj=NULL,*details; char *hash=NULL; uint8_t digest[32]; int ok=0;
    if (!out || !len) return 0;
    *out=NULL; *len=0;
    if (!id || (include_signing!=0 && include_signing!=1) || (include_encryption!=0 && include_encryption!=1) ||
        (include_details!=0 && include_details!=1) || (!include_signing && !include_encryption) ||
        (include_signing && !id->sign_pub) || (include_encryption && !id->kem_pub)) return 0;
    obj=json_object();
    if (!obj || json_object_set_new(obj,"version",json_integer(1))!=0 ||
        json_object_set(obj,"fingerprint",json_object_get(id->public_data,"fingerprint"))!=0 ||
        json_object_set(obj,"signingKeyType",json_object_get(id->public_data,"signingKeyType"))!=0 ||
        json_object_set(obj,"encryptionKeyType",json_object_get(id->public_data,"encryptionKeyType"))!=0 ||
        json_object_set(obj,"signingKeyDetails",json_object_get(id->public_data,"signingKeyDetails"))!=0 ||
        json_object_set(obj,"encryptionKeyDetails",json_object_get(id->public_data,"encryptionKeyDetails"))!=0) goto done;
    if (include_signing) {
        if (json_object_set(obj,"signingKey",json_object_get(id->public_data,"signingKey"))!=0) goto done;
    } else if (id->sign_pub) {
        if (!ebp_sha256(id->sign_pub,id->sign_pub_len,digest) || !(hash=hexencode(digest,32)) ||
            json_object_set_new(obj,"signingKeyHash",json_string(hash))!=0) goto done;
        free(hash); hash=NULL;
    } else if (json_object_set(obj,"signingKeyHash",json_object_get(id->public_data,"signingKeyHash"))!=0) goto done;
    if (include_encryption) {
        if (json_object_set(obj,"encryptionKey",json_object_get(id->public_data,"encryptionKey"))!=0) goto done;
    } else if (id->kem_pub) {
        if (!ebp_sha256(id->kem_pub,id->kem_pub_len,digest) || !(hash=hexencode(digest,32)) ||
            json_object_set_new(obj,"encryptionKeyHash",json_string(hash))!=0) goto done;
        free(hash); hash=NULL;
    } else if (json_object_set(obj,"encryptionKeyHash",json_object_get(id->public_data,"encryptionKeyHash"))!=0) goto done;
    if (include_details) {
        details=json_object_get(id->public_data,"details");
        if (details) { if (json_object_set(obj,"details",details)!=0) goto done; }
        else if (json_object_set_new(obj,"details",json_object())!=0) goto done;
    }
    ok=dump_json(obj,out,len);
done:
    free(hash); json_decref(obj); return ok;
}
static char *key_json(const char *name, const uint8_t *pub, size_t pub_len,
                      const uint8_t *priv, size_t priv_len, int use_hex) {
    uint8_t digest[32]; char *pubstr=NULL,*privstr=NULL,*fp=NULL,*out=NULL; json_t *obj=NULL;
    if (!ebp_sha256(pub,pub_len,digest)) goto done;
    fp=hexencode(digest,sizeof(digest));
    pubstr=use_hex?hexencode(pub,pub_len):b64encode(pub,pub_len);
    privstr=use_hex?hexencode(priv,priv_len):b64encode(priv,priv_len);
    if (!fp || !pubstr || !privstr) goto done;
    obj=json_pack("{s:s,s:s,s:s,s:s}","variant",name,"fingerprint",fp,"publicKey",pubstr,"secretKey",privstr);
    if (obj) out=json_dumps(obj,JSON_COMPACT | JSON_ENSURE_ASCII);
done:
    if (obj) { wipe_json_strings(obj); json_decref(obj); }
    if (privstr) ebp_secure_free(privstr,strlen(privstr));
    free(pubstr); free(fp); OPENSSL_cleanse(digest,sizeof(digest)); return out;
}
int ebp_identity_store_with_key(const ebp_identity *id, const uint8_t key[32], const uint8_t salt[16],
                                uint8_t **out, size_t *out_len) {
    char *sign=NULL,*kem=NULL,*private_text=NULL,*encoded=NULL;
    json_t *private_obj=NULL,*storage=NULL;
    uint8_t *cipher=NULL,*aad=NULL; size_t cipher_len=0,aad_len=0; int ok=0;
    if (!out || !out_len) return 0;
    *out=NULL; *out_len=0;
    if (!ebp_identity_is_private(id) || !key || !salt) return 0;
    sign=key_json(identity_variant_info(id->sign_algorithm)->name,id->sign_pub,id->sign_pub_len,id->sign_priv,id->sign_priv_len,0);
    kem=key_json(identity_variant_info(id->kem_algorithm)->name,id->kem_pub,id->kem_pub_len,id->kem_priv,id->kem_priv_len,1);
    if (!sign || !kem) goto done;
    private_obj=json_pack("{s:s,s:s,s:s,s:s}","signingKey",sign,"encryptionKey",kem,
                          "signingKeyType",id->sphincs?"sphincs":"dilithium","encryptionKeyType",kem_type(id->kem_algorithm));
    if (!private_obj || !(private_text=json_dumps(private_obj,JSON_COMPACT | JSON_ENSURE_ASCII)) ||
        !(aad=storage_aad(id->public_data,3,&aad_len)) ||
        !ebp_aes_encrypt(key,salt,(const uint8_t *)private_text,strlen(private_text),aad,aad_len,&cipher,&cipher_len) ||
        !(encoded=b64encode(cipher,cipher_len))) goto done;
    storage=json_pack("{s:i,s:s,s:O,s:s}","version",3,"protocolVersion",PROTOCOL_VERSION,"public",id->public_data,"encrypted",encoded);
    if (!storage || !dump_json(storage,out,out_len)) goto done;
    ok=1;
done:
    if (sign) ebp_secure_free(sign,strlen(sign));
    if (kem) ebp_secure_free(kem,strlen(kem));
    if (private_text) ebp_secure_free(private_text,strlen(private_text));
    if (private_obj) { wipe_json_strings(private_obj); json_decref(private_obj); }
    json_decref(storage); free(encoded); free(cipher); free(aad); return ok;
}
int ebp_identity_store(const ebp_identity *id, const uint8_t *password, size_t password_len,
                       uint8_t **out, size_t *out_len) {
    uint8_t salt[16]={0},key[32]={0}; int ok=0;
    if (!out || !out_len) return 0;
    *out=NULL; *out_len=0;
    if ((!password && password_len) || !ebp_identity_is_private(id)) return 0;
    if (RAND_bytes(salt,sizeof(salt))==1 && ebp_derive_storage_key(password,password_len,salt,key))
        ok=ebp_identity_store_with_key(id,key,salt,out,out_len);
    OPENSSL_cleanse(key,sizeof(key)); OPENSSL_cleanse(salt,sizeof(salt)); return ok;
}
static int validate_keypair(int alg, const uint8_t *pub, size_t pub_len, const uint8_t *priv, size_t priv_len) {
    static const uint8_t challenge[] = "ebp::identity-storage::key-check::v1";
    const identity_variant *variant = identity_variant_info(alg);
    if (variant && variant->sphincs == 1) {
        /* FIPS 205 encodes SK.seed || SK.prf || PK.seed || PK.root. */
        const size_t n = variant->public_len / 2;
        uint8_t *rebuilt_pub = NULL, *rebuilt_priv = NULL;
        size_t rebuilt_pub_len = 0, rebuilt_priv_len = 0;
        int ok = priv_len == 4 * n &&
            ebp_pq_keygen(alg,priv,3 * n,&rebuilt_pub,&rebuilt_pub_len,&rebuilt_priv,&rebuilt_priv_len) &&
            equal_key(pub,pub_len,rebuilt_pub,rebuilt_pub_len) &&
            equal_key(priv,priv_len,rebuilt_priv,rebuilt_priv_len);
        free(rebuilt_pub);
        ebp_secure_free(rebuilt_priv,rebuilt_priv_len);
        return ok;
    }
    uint8_t *data = NULL, left[32] = {0}, right[32] = {0};
    size_t len = 0; int ok = 0;
    if (identity_kem_ciphertext_len(alg)) {
        if (ebp_pq_encapsulate_variant(alg,pub,pub_len,&data,&len,left) &&
            ebp_pq_decapsulate_variant(alg,priv,priv_len,data,len,right) &&
            CRYPTO_memcmp(left,right,sizeof(left)) == 0) ok = 1;
    } else {
        if (ebp_pq_sign(alg,priv,priv_len,challenge,sizeof(challenge)-1,&data,&len) &&
            ebp_pq_verify(alg,pub,pub_len,challenge,sizeof(challenge)-1,data,len)) ok = 1;
    }
    free(data); OPENSSL_cleanse(left,sizeof(left)); OPENSSL_cleanse(right,sizeof(right)); return ok;
}
static int import_private_json(ebp_identity *id, const char *encoded, int is_signing) {
    json_error_t error; json_t *obj=NULL;
    uint8_t *pub=NULL,*priv=NULL,*derived=NULL; size_t pub_len=0,priv_len=0,derived_len=0;
    const char *expect_variant=identity_variant_info(is_signing?id->sign_algorithm:id->kem_algorithm)->name;
    const uint8_t *expected_pub=is_signing?id->sign_pub:id->kem_pub;
    size_t expected_len=is_signing?id->sign_pub_len:id->kem_pub_len;
    int alg=is_signing?id->sign_algorithm:id->kem_algorithm, ok=0;
    if (!encoded || !(obj=json_loads(encoded,JSON_REJECT_DUPLICATES,&error)) ||
        !json_is_object(obj) || !equals(strfield(obj,"variant"),expect_variant)) goto done;
    if (is_signing) {
        if (!b64decode(strfield(obj,"publicKey"),&pub,&pub_len) || !b64decode(strfield(obj,"secretKey"),&priv,&priv_len)) goto done;
    } else {
        if (!hexdecode(strfield(obj,"publicKey"),&pub,&pub_len) || !hexdecode(strfield(obj,"secretKey"),&priv,&priv_len)) goto done;
    }
    if (!equal_key(pub,pub_len,expected_pub,expected_len) ||
        !ebp_pq_public_from_private(alg,priv,priv_len,&derived,&derived_len) ||
        !equal_key(derived,derived_len,expected_pub,expected_len) ||
        !validate_keypair(alg,expected_pub,expected_len,priv,priv_len)) goto done;
    if (is_signing) { id->sign_priv=priv; id->sign_priv_len=priv_len; }
    else { id->kem_priv=priv; id->kem_priv_len=priv_len; }
    priv=NULL; ok=1;
done:
    if (obj) { wipe_json_strings(obj); json_decref(obj); }
    free(pub); free(derived); ebp_secure_free(priv,priv_len); return ok;
}
static int identity_load_internal(const uint8_t *data, size_t len, const uint8_t *password, size_t password_len,
                                  const uint8_t *provided_key, int unlock, ebp_identity **out) {
    json_error_t error; json_t *root=NULL,*private_obj=NULL,*pub,*version;
    ebp_identity *id=NULL; uint8_t *cipher=NULL,*plain=NULL,*aad=NULL, key[32]={0};
    size_t cipher_len=0,plain_len=0,aad_len=0; const char *encoded; int ok=0;
    if (!out) return 0;
    *out=NULL;
    if (!data || !len || (unlock != 0 && unlock != 1) || (!password && password_len)) return 0;
    root=json_loadb((const char *)data,len,JSON_REJECT_DUPLICATES|JSON_ALLOW_NUL,&error);
    if (!json_is_object(root)) goto done;
    version=json_object_get(root,"version"); pub=json_object_get(root,"public"); encoded=strfield(root,"encrypted");
    if (!ebp_json_is_safe_integer(version) || (ebp_json_safe_integer(version)!=2 && ebp_json_safe_integer(version)!=3) || !equals(strfield(root,"protocolVersion"),PROTOCOL_VERSION) ||
        !json_is_object(pub) || !encoded) goto done;
    id=calloc(1,sizeof(*id)); if (!id || !(id->public_data=json_deep_copy(pub)) || !validate_public(id) || !id->sign_pub || !id->kem_pub) goto done;
    if (unlock) {
        if (!b64decode(encoded,&cipher,&cipher_len) || cipher_len < 45 || cipher[0] != 4) goto done;
        if (provided_key) memcpy(key,provided_key,sizeof(key));
        else if (!ebp_derive_storage_key(password,password_len,cipher+1,key)) goto done;
        aad=storage_aad(pub,(int)ebp_json_safe_integer(version),&aad_len);
        if (!aad || !ebp_aes_decrypt(key,cipher,cipher_len,aad,aad_len,&plain,&plain_len)) goto done;
        private_obj=json_loadb((const char *)plain,plain_len,JSON_REJECT_DUPLICATES,&error);
        if (!json_is_object(private_obj) ||
            !equals(strfield(private_obj,"signingKeyType"),id->sphincs?"sphincs":"dilithium") ||
            !equals(strfield(private_obj,"encryptionKeyType"),kem_type(id->kem_algorithm)) ||
            !import_private_json(id,strfield(private_obj,"signingKey"),1) ||
            !import_private_json(id,strfield(private_obj,"encryptionKey"),0)) goto done;
    }
    *out=id; id=NULL; ok=1;
done:
    if (private_obj) { wipe_json_strings(private_obj); json_decref(private_obj); }
    json_decref(root); free(cipher); free(aad); ebp_secure_free(plain,plain_len);
    OPENSSL_cleanse(key,sizeof(key)); ebp_identity_free(id); return ok;
}
int ebp_identity_load(const uint8_t *data, size_t len, const uint8_t *password, size_t password_len,
                      int unlock, ebp_identity **out) {
    return identity_load_internal(data,len,password,password_len,NULL,unlock,out);
}
int ebp_identity_load_with_key(const uint8_t *data, size_t len, const uint8_t key[32], ebp_identity **out) {
    if (!key) { if (out) *out=NULL; return 0; }
    return identity_load_internal(data,len,NULL,0,key,1,out);
}
int ebp_identity_sign(const ebp_identity *id, int purpose, const uint8_t *message, size_t message_len,
                      const uint8_t *salt, size_t salt_len, uint8_t **signature, size_t *signature_len) {
    uint8_t *envelope=NULL; size_t len=0; int ok=0;
    if (!signature || !signature_len) return 0;
    *signature=NULL; *signature_len=0;
    if (!ebp_identity_is_private(id) || !ebp_message_envelope(purpose,message,message_len,salt,salt_len,&envelope,&len)) return 0;
    ok=ebp_pq_sign(id->sign_algorithm,id->sign_priv,id->sign_priv_len,envelope,len,signature,signature_len);
    ebp_secure_free(envelope,len); return ok;
}
int ebp_identity_verify(const ebp_identity *id, int purpose, const uint8_t *message, size_t message_len,
                        const uint8_t *salt, size_t salt_len, const uint8_t *signature, size_t signature_len) {
    uint8_t *envelope=NULL; size_t len=0; int ok=0;
    if (!id || !ebp_message_envelope(purpose,message,message_len,salt,salt_len,&envelope,&len)) return 0;
    ok=ebp_pq_verify(id->sign_algorithm,id->sign_pub,id->sign_pub_len,envelope,len,signature,signature_len);
    ebp_secure_free(envelope,len); return ok;
}
int ebp_identity_sign_encrypt(const ebp_identity *sender, const ebp_identity *recipient,
                              const uint8_t *message, size_t message_len, uint8_t **ciphertext, size_t *ciphertext_len) {
    const char *fingerprint; json_t *inner=NULL; char *sig64=NULL,*json=NULL;
    uint8_t *envelope=NULL,*signature=NULL; size_t envelope_len=0,signature_len=0; int ok=0;
    if (!ciphertext || !ciphertext_len) return 0;
    *ciphertext=NULL; *ciphertext_len=0;
    if (!ebp_identity_is_private(sender) || !recipient || (!message && message_len)) return 0;
    fingerprint=strfield(recipient->public_data,"fingerprint");
    if (!fingerprint || !ebp_recipient_envelope((const uint8_t *)fingerprint,strlen(fingerprint),message,message_len,NULL,0,&envelope,&envelope_len) ||
        !ebp_pq_sign(sender->sign_algorithm,sender->sign_priv,sender->sign_priv_len,envelope,envelope_len,&signature,&signature_len) ||
        !(sig64=b64encode(signature,signature_len))) goto done;
    inner=json_object();
    if (!inner || json_object_set_new(inner,"type",json_string("ebp-encrypted-signed-inner"))!=0 ||
        json_object_set_new(inner,"message",json_stringn((const char *)(message?message:(const uint8_t *)""),message_len))!=0 ||
        json_object_set_new(inner,"signature",json_string(sig64))!=0 ||
        json_object_set_new(inner,"envelopeVersion",json_integer(2))!=0 ||
        json_object_set_new(inner,"recipientFingerprint",json_string(fingerprint))!=0 ||
        !(json=json_dumps(inner,JSON_COMPACT)) ||
        !ebp_kem_encrypt_variant(recipient->kem_algorithm,recipient->kem_pub,recipient->kem_pub_len,(const uint8_t *)json,strlen(json),ciphertext,ciphertext_len)) goto done;
    ok=1;
done:
    if (inner) { wipe_json_strings(inner); json_decref(inner); }
    if (json) ebp_secure_free(json,strlen(json));
    ebp_secure_free(envelope,envelope_len); free(signature); free(sig64); return ok;
}
int ebp_identity_decrypt_verify(const ebp_identity *recipient, const ebp_identity *sender,
                                const uint8_t *ciphertext, size_t ciphertext_len,
                                uint8_t **message, size_t *message_len, int *verified) {
    uint8_t *plain=NULL,*signature=NULL,*envelope=NULL,*output=NULL;
    size_t plain_len=0,signature_len=0,envelope_len=0,n;
    json_t *inner=NULL,*value,*vversion; json_error_t error;
    const char *text,*signature64,*fingerprint,*expected; int ok=0;
    if (!message || !message_len || !verified) return 0;
    *message=NULL; *message_len=0; *verified=0;
    if (!ebp_identity_is_private(recipient) || !sender ||
        !ebp_kem_decrypt_variant(recipient->kem_algorithm,recipient->kem_priv,recipient->kem_priv_len,ciphertext,ciphertext_len,&plain,&plain_len)) goto done;
    inner=json_loadb((const char *)plain,plain_len,JSON_REJECT_DUPLICATES|JSON_ALLOW_NUL,&error);
    if (!json_is_object(inner)) goto done;
    value=json_object_get(inner,"message"); text=json_string_value(value);
    if (!text) goto done;
    n=json_string_length(value);
    output=malloc(n?n:1); if (!output) goto done;
    if (n) memcpy(output,text,n);
    expected=strfield(recipient->public_data,"fingerprint"); fingerprint=strfield(inner,"recipientFingerprint");
    signature64=strfield(inner,"signature"); vversion=json_object_get(inner,"envelopeVersion");
    if (equals(strfield(inner,"type"),"ebp-encrypted-signed-inner") &&
        ebp_json_is_safe_integer(vversion) && ebp_json_safe_integer(vversion)==2 && equals(fingerprint,expected) &&
        b64decode(signature64,&signature,&signature_len) &&
        ebp_recipient_envelope((const uint8_t *)expected,strlen(expected),(const uint8_t *)text,n,NULL,0,&envelope,&envelope_len) &&
        ebp_pq_verify(sender->sign_algorithm,sender->sign_pub,sender->sign_pub_len,envelope,envelope_len,signature,signature_len)) *verified=1;
    *message=output; *message_len=n; output=NULL; ok=1;
done:
    if (inner) { wipe_json_strings(inner); json_decref(inner); }
    ebp_secure_free(plain,plain_len); ebp_secure_free(output,output?n:0); free(signature); ebp_secure_free(envelope,envelope_len); return ok;
}
static char *detail_key(const uint8_t *path, size_t len) {
    char *key;
    if ((!path && len) || len==SIZE_MAX || (len && memchr(path,0,len))) return NULL;
    key=malloc(len+1); if (!key) return NULL;
    if (len) memcpy(key,path,len);
    key[len]='\0'; return key;
}
typedef struct { json_int_t nonce, timestamp; } detail_order;
static int compare_detail_order(const void *a, const void *b) {
    const detail_order *x=a,*y=b; return x->nonce<y->nonce?-1:x->nonce>y->nonce?1:0;
}
int ebp_identity_verify_details(const ebp_identity *id) {
    json_t *details,*pair,*record=NULL,*path,*detail,*nonce,*timestamp,*signature,*proof;
    const char *key,*encoded; void *it; detail_order *ordered=NULL; size_t n,i=0,len; uint8_t *raw=NULL; json_error_t error; int ok=0;
    if (!id) return 0;
    details=json_object_get(id->public_data,"details");
    if (!details) return 1;
    if (!json_is_object(details)) return 0;
    n=json_object_size(details); if (n>SIZE_MAX/sizeof(*ordered)) return 0;
    ordered=malloc((n?n:1)*sizeof(*ordered)); if (!ordered) return 0;
    for (it=json_object_iter(details); it; it=json_object_iter_next(details,it)) {
        key=json_object_iter_key(it); pair=json_object_iter_value(it);
        if (!json_is_array(pair) || json_array_size(pair)!=2) goto done;
        detail=json_array_get(pair,0); proof=json_array_get(pair,1); encoded=json_string_value(proof);
        if (!json_is_string(detail) || !encoded || strlen(encoded)!=json_string_length(proof) ||
            !hexdecode(encoded,&raw,&len)) goto done;
        record=json_loadb((const char *)raw,len,JSON_REJECT_DUPLICATES|JSON_ALLOW_NUL,&error); free(raw); raw=NULL;
        if (!json_is_object(record) || !ebp_json_is_safe_integer(json_object_get(record,"version")) ||
            ebp_json_safe_integer(json_object_get(record,"version"))!=2) goto done;
        path=json_object_get(record,"path"); nonce=json_object_get(record,"nonce"); timestamp=json_object_get(record,"timestamp"); signature=json_object_get(record,"signature");
        if (!json_is_string(path) || json_string_length(path)!=strlen(key) || memcmp(json_string_value(path),key,strlen(key))!=0 ||
            !json_is_string(json_object_get(record,"detail")) ||
            json_string_length(json_object_get(record,"detail"))!=json_string_length(detail) ||
            memcmp(json_string_value(json_object_get(record,"detail")),json_string_value(detail),json_string_length(detail))!=0 ||
            !ebp_json_is_safe_integer(nonce) || ebp_json_safe_integer(nonce)<0 || ebp_json_safe_integer(nonce)>INT64_C(9007199254740991) ||
            !ebp_json_is_safe_integer(timestamp) || ebp_json_safe_integer(timestamp)<-INT64_C(9007199254740991) || ebp_json_safe_integer(timestamp)>INT64_C(9007199254740991) ||
            !json_is_string(signature) || json_string_length(signature)==0) goto done;
        ordered[i].nonce=ebp_json_safe_integer(nonce); ordered[i++].timestamp=ebp_json_safe_integer(timestamp);
        json_decref(record); record=NULL;
    }
    qsort(ordered,n,sizeof(*ordered),compare_detail_order);
    for (i=1; i<n; i++) if (ordered[i-1].nonce==ordered[i].nonce || ordered[i-1].timestamp>=ordered[i].timestamp) goto done;
    ok=1;
done:
    free(raw); free(ordered); json_decref(record); return ok;
}
int ebp_identity_revocation_json(const ebp_identity *id, int type, const uint8_t *path, size_t path_len,
                                 uint8_t **out, size_t *out_len) {
    json_t *value=NULL,*record=NULL,*details; json_error_t error; char *key=NULL; const char *encoded;
    uint8_t *raw=NULL; size_t len=0; int ok=0;
    if (!out || !out_len) return 0;
    *out=NULL; *out_len=0;
    if (!id || (type!=1 && type!=2)) return 0;
    if (type==1) {
        if (!(key=detail_key(path,path_len))) return 0;
        details=json_object_get(id->public_data,"revokedDetails");
        value=json_is_object(details)?json_object_get(details,key):NULL;
    } else value=json_object_get(id->public_data,"revocationCertificate");
    encoded=json_string_value(value);
    if (!encoded || strlen(encoded)!=json_string_length(value) || !hexdecode(encoded,&raw,&len) ||
        !(record=json_loadb((const char *)raw,len,JSON_REJECT_DUPLICATES|JSON_ALLOW_NUL,&error)) || !json_is_object(record) ||
        !ebp_json_is_safe_integer(json_object_get(record,"version")) || ebp_json_safe_integer(json_object_get(record,"version"))!=2 ||
        !equals(strfield(record,"type"),type==1?"detail":"identity") || !strfield(record,"fingerprint") ||
        !ebp_json_is_safe_integer(json_object_get(record,"nonce")) || !ebp_json_is_safe_integer(json_object_get(record,"timestamp")) ||
        !strfield(record,"signature")) goto done;
    ok=dump_json(record,out,out_len);
done:
    free(key); free(raw); json_decref(record); return ok;
}
int ebp_identity_attach_detail(ebp_identity *id, const uint8_t *path, size_t path_len,
                               const uint8_t *detail, size_t detail_len, int64_t timestamp) {
    char *key=NULL; uint8_t *proof=NULL; size_t proof_len=0; json_t *copy=NULL,*details,*nonce_value,*pair=NULL;
    json_int_t nonce; int ok=0;
    if (!ebp_identity_is_private(id) || (!detail && detail_len) || !(key=detail_key(path,path_len))) return 0;
    copy=json_deep_copy(id->public_data); if (!copy) goto done;
    details=json_object_get(copy,"details");
    if (!details) { if (json_object_set_new(copy,"details",json_object())!=0) goto done; details=json_object_get(copy,"details"); }
    if (!json_is_object(details)) goto done;
    nonce_value=json_object_get(copy,"detailsNonce");
    if (nonce_value && !ebp_json_is_safe_integer(nonce_value)) goto done;
    nonce=nonce_value?ebp_json_safe_integer(nonce_value):0;
    if (nonce<0 || nonce>=INT64_C(9007199254740991) ||
        !ebp_detail_proof_create(id,path,path_len,detail,detail_len,(uint64_t)nonce,timestamp,&proof,&proof_len)) goto done;
    pair=json_array();
    if (!pair || json_array_append_new(pair,json_stringn((const char *)(detail?detail:(const uint8_t *)""),detail_len))!=0 ||
        json_array_append_new(pair,json_stringn((const char *)proof,proof_len))!=0 ||
        json_object_set(details,key,pair)!=0 || json_object_set_new(copy,"detailsNonce",json_integer(nonce+1))!=0) goto done;
    json_decref(id->public_data); id->public_data=copy; copy=NULL; ok=1;
done:
    free(key); ebp_secure_free(proof,proof_len); json_decref(pair); json_decref(copy); return ok;
}
int ebp_identity_get_detail(const ebp_identity *id, const uint8_t *path, size_t path_len,
                            uint8_t **out, size_t *out_len) {
    char *key=NULL; json_t *details,*pair,*detail,*proof; const char *text,*encoded;
    size_t n; uint8_t *copy=NULL; int ok=0;
    if (!out || !out_len) return 0;
    *out=NULL; *out_len=0;
    if (!id || !(key=detail_key(path,path_len))) return 0;
    details=json_object_get(id->public_data,"details"); pair=json_is_object(details)?json_object_get(details,key):NULL;
    detail=json_is_array(pair)?json_array_get(pair,0):NULL; proof=json_is_array(pair)?json_array_get(pair,1):NULL;
    text=json_string_value(detail); encoded=json_string_value(proof);
    if (!text || !encoded || strlen(encoded)!=json_string_length(proof) ||
        !ebp_detail_proof_verify(id->sign_algorithm,id->sign_pub,id->sign_pub_len,path,path_len,
                                 (const uint8_t *)text,json_string_length(detail),(const uint8_t *)encoded,strlen(encoded),NULL,NULL)) goto done;
    n=json_string_length(detail); copy=malloc(n?n:1); if (!copy) goto done;
    if (n) memcpy(copy,text,n);
    *out=copy; *out_len=n; copy=NULL; ok=1;
done:
    free(key); free(copy); return ok;
}
int ebp_identity_is_revoked(const ebp_identity *id) {
    json_t *value;
    if (!id) return 0;
    value=json_object_get(id->public_data,"revocationCertificate");
    return value && !json_is_null(value);
}
int ebp_identity_is_detail_revoked(const ebp_identity *id, const uint8_t *path, size_t path_len) {
    char *key; json_t *revoked; int found=0;
    if (!id || !(key=detail_key(path,path_len))) return 0;
    revoked=json_object_get(id->public_data,"revokedDetails");
    if (json_is_object(revoked) && json_object_get(revoked,key)) found=1;
    free(key); return found;
}
int ebp_identity_revoke(ebp_identity *id, int type, const uint8_t *target, size_t target_len,
                        const uint8_t *reason, size_t reason_len, int64_t timestamp,
                        uint8_t **certificate, size_t *certificate_len) {
    char *key=NULL; uint8_t *encoded=NULL; size_t encoded_len=0;
    json_t *copy=NULL,*details,*revoked,*nonce_value,*existing; json_int_t nonce; int ok=0;
    if (!certificate || !certificate_len) return 0;
    *certificate=NULL; *certificate_len=0;
    if (!ebp_identity_is_private(id) || (type!=1 && type!=2) || (!reason && reason_len)) return 0;
    if (type==1) {
        if (!target || !(key=detail_key(target,target_len))) return 0;
        details=json_object_get(id->public_data,"details");
        if (!json_is_object(details) || !json_object_get(details,key)) goto done;
    } else {
        if (target || target_len) goto done;
        existing=json_object_get(id->public_data,"revocationCertificate");
        if (json_is_string(existing) && json_string_length(existing)>0) goto done;
    }
    nonce_value=json_object_get(id->public_data,"revocationNonce");
    if (nonce_value && !ebp_json_is_safe_integer(nonce_value)) goto done;
    nonce=nonce_value?ebp_json_safe_integer(nonce_value):0;
    if (nonce<0 || nonce>=INT64_C(9007199254740991) ||
        !ebp_revocation_create(id,type,(uint64_t)nonce,timestamp,reason,reason_len,target,target_len,&encoded,&encoded_len) ||
        !(copy=json_deep_copy(id->public_data))) goto done;
    if (type==1) {
        details=json_object_get(copy,"details"); revoked=json_object_get(copy,"revokedDetails");
        if (!revoked) { if (json_object_set_new(copy,"revokedDetails",json_object())!=0) goto done; revoked=json_object_get(copy,"revokedDetails"); }
        if (!json_is_object(revoked) || json_object_set_new(revoked,key,json_stringn((const char *)encoded,encoded_len))!=0 ||
            json_object_del(details,key)!=0) goto done;
    } else if (json_object_set_new(copy,"revocationCertificate",json_stringn((const char *)encoded,encoded_len))!=0) goto done;
    if (json_object_set_new(copy,"revocationNonce",json_integer(nonce+1))!=0) goto done;
    json_decref(id->public_data); id->public_data=copy; copy=NULL;
    *certificate=encoded; *certificate_len=encoded_len; encoded=NULL; ok=1;
done:
    free(key); free(encoded); json_decref(copy); return ok;
}
int ebp_identity_sign_multi(const ebp_identity *id, const uint8_t *message, size_t message_len,
                            const uint8_t *recipients, size_t recipients_len, const uint8_t *manifest, size_t manifest_len,
                            const uint8_t *salt, size_t salt_len, uint8_t **signature, size_t *signature_len) {
    uint8_t *envelope=NULL; size_t len=0; int ok=0;
    if (!signature || !signature_len) return 0;
    *signature=NULL; *signature_len=0;
    if (!ebp_identity_is_private(id) || !ebp_multi_envelope(message,message_len,recipients,recipients_len,manifest,manifest_len,salt,salt_len,&envelope,&len)) return 0;
    ok=ebp_pq_sign(id->sign_algorithm,id->sign_priv,id->sign_priv_len,envelope,len,signature,signature_len);
    ebp_secure_free(envelope,len); return ok;
}
int ebp_identity_verify_multi(const ebp_identity *id, const uint8_t *message, size_t message_len,
                              const uint8_t *recipients, size_t recipients_len, const uint8_t *manifest, size_t manifest_len,
                              const uint8_t *salt, size_t salt_len, const uint8_t *signature, size_t signature_len) {
    uint8_t *envelope=NULL; size_t len=0; int ok=0;
    if (!id || !ebp_multi_envelope(message,message_len,recipients,recipients_len,manifest,manifest_len,salt,salt_len,&envelope,&len)) return 0;
    ok=ebp_pq_verify(id->sign_algorithm,id->sign_pub,id->sign_pub_len,envelope,len,signature,signature_len);
    ebp_secure_free(envelope,len); return ok;
}

static int set_owned(json_t *object, const char *key, json_t *value) {
    return value && json_object_set_new(object,key,value)==0;
}
static int append_owned(json_t *array, json_t *value) {
    return value && json_array_append_new(array,value)==0;
}
static int json_object_dump(const json_t *value, uint8_t **out, size_t *len) {
    char *text=json_dumps(value,JSON_COMPACT);
    if (!text) return 0;
    *out=(uint8_t *)text; *len=strlen(text); return 1;
}
static json_t *normalize_multi(const json_t *recipients, const uint8_t *manifest, size_t manifest_len) {
    uint8_t *recipients_text=NULL,*normalized=NULL; size_t recipients_len=0,normalized_len=0;
    json_error_t error; json_t *result=NULL;
    if (!json_object_dump(recipients,&recipients_text,&recipients_len) ||
        !ebp_multi_normalize(recipients_text,recipients_len,manifest,manifest_len,&normalized,&normalized_len)) goto done;
    result=json_loadb((const char *)normalized,normalized_len,JSON_REJECT_DUPLICATES|JSON_ALLOW_NUL,&error);
done:
    free(recipients_text); free(normalized); return result;
}
static int fingerprint_in_array(const json_t *array, const char *fp) {
    if (!json_is_array(array) || !fp) return 0;
    for (size_t i=0; i<json_array_size(array); i++) {
        json_t *value=json_array_get(array,i); const char *str=json_string_value(value);
        if (str && json_string_length(value)==strlen(fp) && memcmp(str,fp,strlen(fp))==0) return 1;
    }
    return 0;
}
int ebp_identity_sign_encrypt_many(const ebp_identity *sender, const ebp_identity *const *recipients, size_t count,
                                   const uint8_t *message, size_t message_len, const uint8_t *manifest, size_t manifest_len,
                                   const uint8_t *content_key, uint8_t **out, size_t *out_len) {
    const ebp_identity **unique=NULL; size_t unique_count=0; json_t *seen=NULL,*fps=NULL,*norm=NULL,*normalized_fps,*normalized_manifest,*inner=NULL,*entries=NULL,*result=NULL;
    uint8_t key[32]={0},nonce[12]={0},*fps_json=NULL,*manifest_json=NULL,*signature=NULL,*cipher=NULL,*wrapped=NULL;
    size_t fps_len=0,manifest_len2=0,signature_len=0,cipher_len=0,wrapped_len=0;
    char *sig64=NULL,*inner_text=NULL,*key_hex=NULL,*nonce_hex=NULL,*cipher_hex=NULL; int ok=0;
    if (!out || !out_len) return 0;
    *out=NULL; *out_len=0;
    if (!ebp_identity_is_private(sender) || !recipients || !count || count>SIZE_MAX/sizeof(*unique) ||
        (!message && message_len) || !manifest) return 0;
    unique=calloc(count,sizeof(*unique)); fps=json_array(); entries=json_array(); seen=json_object();
    if (!unique || !fps || !entries || !seen) goto done;
    for (size_t i=0; i<count; i++) {
        const char *fp;
        if (!recipients[i] || !(fp=strfield(recipients[i]->public_data,"fingerprint")) || !*fp) goto done;
        if (json_object_get(seen,fp)) continue;
        if (json_object_set(seen,fp,json_true())!=0) goto done;
        unique[unique_count++]=recipients[i];
        if (!append_owned(fps,json_string(fp))) goto done;
    }
    norm=normalize_multi(fps,manifest,manifest_len);
    if (!norm || !(normalized_fps=json_object_get(norm,"recipientFingerprints")) ||
        !(normalized_manifest=json_object_get(norm,"attachmentManifest")) ||
        !json_object_dump(normalized_fps,&fps_json,&fps_len) || !json_object_dump(normalized_manifest,&manifest_json,&manifest_len2) ||
        !ebp_identity_sign_multi(sender,message,message_len,fps_json,fps_len,manifest_json,manifest_len2,NULL,0,&signature,&signature_len) ||
        !(sig64=b64encode(signature,signature_len))) goto done;
    inner=json_object();
    if (!inner || !set_owned(inner,"type",json_string("ebp-encrypted-signed-inner-multi")) ||
        !set_owned(inner,"message",json_stringn((const char *)(message?message:(const uint8_t *)""),message_len)) ||
        !set_owned(inner,"signature",json_string(sig64)) || !set_owned(inner,"envelopeVersion",json_integer(4)) ||
        json_object_set(inner,"recipientFingerprints",normalized_fps)!=0 || json_object_set(inner,"attachmentManifest",normalized_manifest)!=0 ||
        !(inner_text=json_dumps(inner,JSON_COMPACT))) goto done;
    if (content_key) memcpy(key,content_key,sizeof(key));
    else if (RAND_bytes(key,sizeof(key))!=1) goto done;
    if (!ebp_content_encrypt(key,(const uint8_t *)inner_text,strlen(inner_text),nonce,&cipher,&cipher_len)) goto done;
    for (size_t i=0; i<unique_count; i++) {
        const char *fp=strfield(unique[i]->public_data,"fingerprint");
        size_t kem_size=identity_kem_ciphertext_len(unique[i]->kem_algorithm);
        json_t *entry=NULL; char *kem_hex=NULL,*wrap_nonce=NULL,*wrap_cipher=NULL;
        if (!kem_size || !ebp_wrap_content_key_variant(unique[i]->kem_algorithm,unique[i]->kem_pub,unique[i]->kem_pub_len,key,&wrapped,&wrapped_len) || wrapped_len<kem_size+12) goto done;
        kem_hex=hexencode(wrapped,kem_size); wrap_nonce=hexencode(wrapped+kem_size,12); wrap_cipher=hexencode(wrapped+kem_size+12,wrapped_len-kem_size-12);
        free(wrapped); wrapped=NULL; wrapped_len=0;
        if (!kem_hex || !wrap_nonce || !wrap_cipher) { free(kem_hex); free(wrap_nonce); free(wrap_cipher); goto done; }
        entry=json_pack("{s:s,s:s,s:s,s:s}","fingerprint",fp,"kemCiphertext",kem_hex,"keyWrapNonce",wrap_nonce,"wrappedContentKey",wrap_cipher);
        free(kem_hex); free(wrap_nonce); free(wrap_cipher);
        if (!entry || !append_owned(entries,entry)) goto done;
    }
    key_hex=hexencode(key,sizeof(key)); nonce_hex=hexencode(nonce,sizeof(nonce)); cipher_hex=hexencode(cipher,cipher_len);
    result=json_object();
    if (!key_hex || !nonce_hex || !cipher_hex || !result || json_object_set(result,"recipients",entries)!=0 ||
        !set_owned(result,"contentNonce",json_string(nonce_hex)) || !set_owned(result,"ciphertext",json_string(cipher_hex)) ||
        !set_owned(result,"contentKey",json_string(key_hex)) || !set_owned(result,"signature",json_string(sig64)) ||
        json_object_set(result,"recipientFingerprints",normalized_fps)!=0 || json_object_set(result,"attachmentManifest",normalized_manifest)!=0 ||
        !dump_json(result,out,out_len)) goto done;
    ok=1;
done:
    free(unique); free(fps_json); free(manifest_json); free(signature); free(sig64); free(cipher); free(wrapped); free(nonce_hex); free(cipher_hex);
    if (key_hex) ebp_secure_free(key_hex,strlen(key_hex));
    if (inner_text) ebp_secure_free(inner_text,strlen(inner_text));
    if (inner) { wipe_json_strings(inner); json_decref(inner); }
    if (result) { wipe_json_strings(result); json_decref(result); }
    json_decref(entries); json_decref(fps); json_decref(norm); json_decref(seen);
    OPENSSL_cleanse(key,sizeof(key)); OPENSSL_cleanse(nonce,sizeof(nonce)); return ok;
}
static int empty_multi_result(uint8_t **out, size_t *out_len) {
    json_t *result=json_pack("{s:s,s:b,s:s,s:s,s:[],s:[]}","message","","verified",0,"verifyStatus","invalid",
                             "contentKey","","recipientFingerprints","attachmentManifest");
    int ok=result && dump_json(result,out,out_len); json_decref(result); return ok;
}
int ebp_identity_decrypt_verify_many(const ebp_identity *recipient, const ebp_identity *sender,
                                     const uint8_t *payload_json, size_t payload_len,
                                     uint8_t **out, size_t *out_len) {
    json_error_t error; json_t *payload=NULL,*entries,*entry=NULL,*inner=NULL,*fps,*manifest,*norm=NULL,*normalized_fps,*normalized_manifest,*result=NULL,*version,*msg_value;
    const char *own_fp,*entry_fp,*kem_hex,*nonce_hex,*wrapped_hex,*cipher_hex,*content_nonce_hex,*signature64,*message;
    uint8_t *kem=NULL,*wrap_nonce=NULL,*wrapped_cipher=NULL,*wrapped=NULL,*content_nonce=NULL,*cipher=NULL,*plain=NULL,*signature=NULL,*fps_json=NULL,*manifest_json=NULL;
    size_t kem_len=0,wrap_nonce_len=0,wrapped_cipher_len=0,wrapped_len=0,content_nonce_len=0,cipher_len=0,plain_len=0,signature_len=0,fps_len=0,manifest_len=0;
    uint8_t key[32]={0}; char *key_hex=NULL; int verified=0,ok=0;
    if (!out || !out_len) return 0;
    *out=NULL; *out_len=0;
    if (!ebp_identity_is_private(recipient) || !sender || !payload_json || !payload_len ||
        !(own_fp=strfield(recipient->public_data,"fingerprint"))) return 0;
    payload=json_loadb((const char *)payload_json,payload_len,JSON_REJECT_DUPLICATES|JSON_ALLOW_NUL,&error);
    entries=json_is_object(payload)?json_object_get(payload,"recipients"):NULL;
    if (!json_is_array(entries)) goto done;
    for (size_t i=0; i<json_array_size(entries); i++) {
        json_t *candidate=json_array_get(entries,i);
        entry_fp=strfield(candidate,"fingerprint");
        if (equals(entry_fp,own_fp)) { entry=candidate; break; }
    }
    if (!entry) { ok=empty_multi_result(out,out_len); goto done; }
    kem_hex=strfield(entry,"kemCiphertext"); nonce_hex=strfield(entry,"keyWrapNonce"); wrapped_hex=strfield(entry,"wrappedContentKey");
    content_nonce_hex=strfield(payload,"contentNonce"); cipher_hex=strfield(payload,"ciphertext");
    if (!hexdecode(kem_hex,&kem,&kem_len) || kem_len!=identity_kem_ciphertext_len(recipient->kem_algorithm) || !hexdecode(nonce_hex,&wrap_nonce,&wrap_nonce_len) || wrap_nonce_len!=12 ||
        !hexdecode(wrapped_hex,&wrapped_cipher,&wrapped_cipher_len) || wrapped_cipher_len>SIZE_MAX-kem_len-wrap_nonce_len ||
        !hexdecode(content_nonce_hex,&content_nonce,&content_nonce_len) || content_nonce_len!=12 || !hexdecode(cipher_hex,&cipher,&cipher_len)) goto done;
    wrapped_len=kem_len+wrap_nonce_len+wrapped_cipher_len; wrapped=malloc(wrapped_len); if (!wrapped) goto done;
    memcpy(wrapped,kem,kem_len); memcpy(wrapped+kem_len,wrap_nonce,wrap_nonce_len); memcpy(wrapped+kem_len+wrap_nonce_len,wrapped_cipher,wrapped_cipher_len);
    if (!ebp_unwrap_content_key_variant(recipient->kem_algorithm,recipient->kem_priv,recipient->kem_priv_len,wrapped,wrapped_len,key) ||
        !ebp_content_decrypt(key,content_nonce,cipher,cipher_len,&plain,&plain_len)) goto done;
    inner=json_loadb((const char *)plain,plain_len,JSON_REJECT_DUPLICATES|JSON_ALLOW_NUL,&error);
    if (!json_is_object(inner)) goto done;
    msg_value=json_object_get(inner,"message"); message=json_string_value(msg_value);
    fps=json_object_get(inner,"recipientFingerprints"); manifest=json_object_get(inner,"attachmentManifest");
    if (!message || !json_is_array(fps) || !json_is_array(manifest) ||
        !json_object_dump(fps,&fps_json,&fps_len) || !json_object_dump(manifest,&manifest_json,&manifest_len) ||
        !(norm=normalize_multi(fps,manifest_json,manifest_len)) ||
        !(normalized_fps=json_object_get(norm,"recipientFingerprints")) || !(normalized_manifest=json_object_get(norm,"attachmentManifest"))) goto done;
    version=json_object_get(inner,"envelopeVersion"); signature64=strfield(inner,"signature");
    if (equals(strfield(inner,"type"),"ebp-encrypted-signed-inner-multi") && ebp_json_is_safe_integer(version) && ebp_json_safe_integer(version)==4 &&
        fingerprint_in_array(fps,own_fp) && b64decode(signature64,&signature,&signature_len) &&
        ebp_identity_verify_multi(sender,(const uint8_t *)message,json_string_length(msg_value),fps_json,fps_len,manifest_json,manifest_len,
                                  NULL,0,signature,signature_len)) verified=1;
    key_hex=hexencode(key,sizeof(key)); result=json_object();
    if (!key_hex || !result || json_object_set(result,"message",msg_value)!=0 || !set_owned(result,"verified",json_boolean(verified)) ||
        !set_owned(result,"verifyStatus",json_string(verified?"valid":"invalid")) || !set_owned(result,"contentKey",json_string(key_hex)) ||
        json_object_set(result,"recipientFingerprints",normalized_fps)!=0 || json_object_set(result,"attachmentManifest",normalized_manifest)!=0 ||
        !dump_json(result,out,out_len)) goto done;
    ok=1;
done:
    free(kem); free(wrap_nonce); free(wrapped_cipher); free(wrapped); free(content_nonce); free(cipher); free(signature); free(fps_json); free(manifest_json);
    if (key_hex) ebp_secure_free(key_hex,strlen(key_hex));
    ebp_secure_free(plain,plain_len); OPENSSL_cleanse(key,sizeof(key));
    if (inner) { wipe_json_strings(inner); json_decref(inner); }
    if (result) { wipe_json_strings(result); json_decref(result); }
    json_decref(norm); json_decref(payload); return ok;
}
int ebp_identity_create_detail_proof(ebp_identity *id, const uint8_t *path, size_t path_len,
                                     const uint8_t *detail, size_t detail_len, int64_t timestamp, int advance_nonce,
                                     uint8_t **proof, size_t *proof_len) {
    json_t *nonce_value; json_int_t nonce; uint8_t *created=NULL; size_t created_len=0;
    if (!proof || !proof_len) return 0;
    *proof=NULL; *proof_len=0;
    if (!ebp_identity_is_private(id) || (advance_nonce!=0 && advance_nonce!=1)) return 0;
    nonce_value=json_object_get(id->public_data,"detailsNonce");
    if (nonce_value && !ebp_json_is_safe_integer(nonce_value)) return 0;
    nonce=nonce_value?ebp_json_safe_integer(nonce_value):0;
    if (nonce<0 || nonce>=INT64_C(9007199254740991) ||
        !ebp_detail_proof_create(id,path,path_len,detail,detail_len,(uint64_t)nonce,timestamp,&created,&created_len)) return 0;
    if (advance_nonce && json_object_set_new(id->public_data,"detailsNonce",json_integer(nonce+1))!=0) {
        free(created); return 0;
    }
    *proof=created; *proof_len=created_len; return 1;
}
int ebp_identity_remove_detail(ebp_identity *id, const uint8_t *path, size_t path_len) {
    char *key; json_t *details; int ok=0;
    if (!ebp_identity_is_private(id) || !(key=detail_key(path,path_len))) return 0;
    details=json_object_get(id->public_data,"details");
    if (json_is_object(details) && json_object_get(details,key)) ok=json_object_del(details,key)==0;
    else ok=1;
    free(key); return ok;
}
int ebp_identity_kem_encrypt(const ebp_identity *recipient, const uint8_t *plaintext, size_t plaintext_len,
                             uint8_t **out, size_t *out_len) {
    if (!out || !out_len) return 0;
    *out=NULL; *out_len=0;
    if (!recipient || !recipient->kem_pub || (!plaintext && plaintext_len)) return 0;
    return ebp_kem_encrypt_variant(recipient->kem_algorithm,recipient->kem_pub,recipient->kem_pub_len,
                                   plaintext,plaintext_len,out,out_len);
}
int ebp_identity_kem_decrypt(const ebp_identity *id, const uint8_t *ciphertext, size_t ciphertext_len,
                             uint8_t **out, size_t *out_len) {
    if (!out || !out_len) return 0;
    *out=NULL; *out_len=0;
    if (!ebp_identity_is_private(id) || !ciphertext) return 0;
    return ebp_kem_decrypt_variant(id->kem_algorithm,id->kem_priv,id->kem_priv_len,ciphertext,ciphertext_len,out,out_len);
}
int ebp_identity_storage_unlocks(const uint8_t *data, size_t len, const uint8_t key[32]) {
    json_error_t error; json_t *root=NULL,*pub,*version; const char *encoded;
    uint8_t *cipher=NULL,*plain=NULL,*aad=NULL; size_t cipher_len=0,plain_len=0,aad_len=0; int ok=0;
    if (!data || !len || !key) return 0;
    root=json_loadb((const char *)data,len,JSON_REJECT_DUPLICATES|JSON_ALLOW_NUL,&error);
    if (!json_is_object(root)) goto done;
    version=json_object_get(root,"version"); pub=json_object_get(root,"public"); encoded=strfield(root,"encrypted");
    if (!ebp_json_is_safe_integer(version) || !json_is_object(pub) || !encoded ||
        !b64decode(encoded,&cipher,&cipher_len) || cipher_len < 45 || cipher[0] != 4 ||
        !(aad=storage_aad(pub,(int)ebp_json_safe_integer(version),&aad_len))) goto done;
    ok=ebp_aes_decrypt(key,cipher,cipher_len,aad,aad_len,&plain,&plain_len);
done:
    json_decref(root); free(cipher); free(aad); ebp_secure_free(plain,plain_len); return ok;
}
