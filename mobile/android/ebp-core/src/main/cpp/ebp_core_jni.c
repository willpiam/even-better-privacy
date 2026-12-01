#include <jni.h>
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <jansson.h>
#include <openssl/crypto.h>
#include <openssl/evp.h>
#include <openssl/rand.h>

#include "ebp_core.h"

/*
 * One JSON request/response entry point keeps the JNI surface small.
 * Request:  {"op": "...", "args": {...}}
 * Response: {"ok": true, "value": ...} or {"ok": false, "error": code, "message": text}
 * Private keys never cross the boundary; identities are referenced by opaque handles.
 */

#define MAX_HANDLES 32
#define HANDLE_IDLE_MS (30LL * 60LL * 1000LL)
#define EMERGENCY_NONCE_BASE 2147483648ULL

typedef struct handle_entry {
  int64_t id;
  ebp_identity *identity;
  pthread_mutex_t lock;
  int refs;
  int released;
  int64_t last_used;
  struct handle_entry *next;
} handle_entry;

static pthread_mutex_t registry_lock = PTHREAD_MUTEX_INITIALIZER;
static handle_entry *registry_head = NULL;
static int64_t next_handle_id = 1;

static int64_t now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void destroy_entry(handle_entry *entry) {
  ebp_identity_free(entry->identity);
  pthread_mutex_destroy(&entry->lock);
  free(entry);
}

/* Caller holds registry_lock. Unlinks released or idle entries no one is using. */
static void prune_locked(int64_t now) {
  handle_entry **link = &registry_head;
  size_t count = 0;
  for (handle_entry *e = registry_head; e; e = e->next) count++;
  while (*link) {
    handle_entry *e = *link;
    int idle = now - e->last_used > HANDLE_IDLE_MS;
    if (e->refs == 0 && (e->released || idle)) {
      *link = e->next;
      destroy_entry(e);
      count--;
      continue;
    }
    link = &e->next;
  }
  while (count >= MAX_HANDLES) {
    handle_entry **oldest = NULL;
    for (link = &registry_head; *link; link = &(*link)->next) {
      if ((*link)->refs == 0 && (!oldest || (*link)->last_used < (*oldest)->last_used)) oldest = link;
    }
    if (!oldest) break;
    handle_entry *e = *oldest;
    *oldest = e->next;
    destroy_entry(e);
    count--;
  }
}

static int64_t register_identity(ebp_identity *identity) {
  handle_entry *entry = calloc(1, sizeof(*entry));
  int64_t id;
  if (!entry) {
    ebp_identity_free(identity);
    return 0;
  }
  pthread_mutex_init(&entry->lock, NULL);
  entry->identity = identity;
  pthread_mutex_lock(&registry_lock);
  entry->last_used = now_ms();
  prune_locked(entry->last_used);
  id = entry->id = next_handle_id++;
  entry->next = registry_head;
  registry_head = entry;
  pthread_mutex_unlock(&registry_lock);
  return id;
}

static handle_entry *acquire_handle(int64_t id) {
  handle_entry *found = NULL;
  pthread_mutex_lock(&registry_lock);
  for (handle_entry *e = registry_head; e; e = e->next) {
    if (e->id == id && !e->released) {
      found = e;
      found->refs++;
      found->last_used = now_ms();
      break;
    }
  }
  pthread_mutex_unlock(&registry_lock);
  if (found) pthread_mutex_lock(&found->lock);
  return found;
}

static void release_acquired(handle_entry *entry) {
  if (!entry) return;
  pthread_mutex_unlock(&entry->lock);
  pthread_mutex_lock(&registry_lock);
  entry->refs--;
  entry->last_used = now_ms();
  pthread_mutex_unlock(&registry_lock);
}

static void release_handle(int64_t id, int all) {
  pthread_mutex_lock(&registry_lock);
  for (handle_entry *e = registry_head; e; e = e->next) {
    if (all || e->id == id) e->released = 1;
  }
  prune_locked(now_ms());
  pthread_mutex_unlock(&registry_lock);
}

/* ---- request helpers ---- */

typedef struct {
  const char *code;
  const char *message;
} op_error;

#define FAIL(c, m) do { err->code = (c); err->message = (m); goto done; } while (0)

static const char *arg_string(const json_t *args, const char *key, size_t *len) {
  const json_t *value = json_object_get(args, key);
  if (!json_is_string(value)) return NULL;
  if (len) *len = json_string_length(value);
  return json_string_value(value);
}

/* Strings that reach C APIs taking NUL-terminated input must not embed NUL. */
static const char *arg_cstring(const json_t *args, const char *key) {
  size_t len = 0;
  const char *text = arg_string(args, key, &len);
  return text && strlen(text) == len ? text : NULL;
}

static int arg_int(const json_t *args, const char *key, json_int_t *out) {
  const json_t *value = json_object_get(args, key);
  if (!json_is_integer(value)) return 0;
  *out = json_integer_value(value);
  return 1;
}

static int arg_bool(const json_t *args, const char *key, int fallback) {
  const json_t *value = json_object_get(args, key);
  if (json_is_boolean(value)) return json_is_true(value);
  return fallback;
}

static int arg_base64(const json_t *args, const char *key, uint8_t **out, size_t *len) {
  size_t text_len = 0;
  const char *text = arg_string(args, key, &text_len);
  *out = NULL;
  *len = 0;
  if (!text) return 0;
  if (text_len == 0) {
    *out = malloc(1);
    return *out != NULL;
  }
  return ebp_base64_decode((const uint8_t *)text, text_len, out, len);
}

static int arg_hex(const json_t *args, const char *key, uint8_t **out, size_t *len) {
  size_t text_len = 0;
  const char *text = arg_string(args, key, &text_len);
  *out = NULL;
  *len = 0;
  if (!text || text_len == 0) return 0;
  return ebp_hex_decode((const uint8_t *)text, text_len, out, len);
}

static json_t *parse_owned_json(uint8_t *text, size_t len) {
  json_t *value = json_loadb((const char *)text, len, JSON_REJECT_DUPLICATES | JSON_ALLOW_NUL | JSON_DECODE_ANY, NULL);
  free(text);
  return value;
}

static json_t *string_from_buffer(uint8_t *data, size_t len) {
  json_t *value = json_stringn((const char *)(data ? data : (uint8_t *)""), len);
  free(data);
  return value;
}

static json_t *base64_from_buffer(const uint8_t *data, size_t len) {
  uint8_t *encoded = NULL;
  size_t encoded_len = 0;
  if (len == 0) return json_string("");
  if (!ebp_base64_encode(data, len, &encoded, &encoded_len)) return NULL;
  return string_from_buffer(encoded, encoded_len);
}

static json_t *hex_from_buffer(const uint8_t *data, size_t len) {
  uint8_t *encoded = NULL;
  size_t encoded_len = 0;
  if (len == 0) return json_string("");
  if (!ebp_hex_encode(data, len, &encoded, &encoded_len)) return NULL;
  return string_from_buffer(encoded, encoded_len);
}

static json_t *identity_public(const ebp_identity *identity) {
  uint8_t *text = NULL;
  size_t len = 0;
  if (!ebp_identity_public_json(identity, &text, &len)) return NULL;
  return parse_owned_json(text, len);
}

/* Contacts and senders arrive as ExternalIdentity / public export objects. */
static ebp_identity *external_identity(const json_t *value) {
  ebp_identity *identity = NULL;
  char *text;
  size_t len;
  if (!json_is_object(value)) return NULL;
  text = json_dumps(value, JSON_COMPACT);
  if (!text) return NULL;
  len = strlen(text);
  if (!ebp_identity_from_embedded_json((const uint8_t *)text, len, NULL, &identity)) {
    ebp_identity_from_public_json((const uint8_t *)text, len, &identity);
  }
  free(text);
  return identity;
}

static int signing_algorithm(const char *type) {
  if (type && strcmp(type, "dilithium") == 0) return EBP_ML_DSA_87;
  if (type && strcmp(type, "sphincs") == 0) return EBP_SLH_DSA_SHA2_256S;
  return 0;
}

static int kem_algorithm(const char *type) {
  if (type && strcmp(type, "kyber") == 0) return EBP_ML_KEM_1024;
  if (type && strcmp(type, "hqc") == 0) return EBP_HQC_5_V5_1;
  if (type && strcmp(type, "frodokem") == 0) return EBP_FRODOKEM_1344_SHAKE;
  return 0;
}

static int purpose_code(const char *purpose) {
  if (!purpose || strcmp(purpose, "message") == 0) return EBP_MESSAGE;
  if (strcmp(purpose, "detail-proof") == 0) return EBP_DETAIL_PROOF;
  if (strcmp(purpose, "revocation") == 0) return EBP_REVOCATION;
  if (strcmp(purpose, "hierarchy") == 0) return EBP_HIERARCHY;
  if (strcmp(purpose, "peer-verification") == 0) return EBP_PEER_VERIFICATION;
  return 0;
}

static handle_entry *acquire_arg_handle(const json_t *args, op_error *err) {
  json_int_t id;
  handle_entry *entry;
  if (!arg_int(args, "handle", &id)) {
    err->code = "invalid_args";
    err->message = "handle is required";
    return NULL;
  }
  entry = acquire_handle((int64_t)id);
  if (!entry) {
    err->code = "unknown_handle";
    err->message = "identity handle is no longer loaded";
  }
  return entry;
}

/* ---- operations ---- */

typedef json_t *(*op_fn)(const json_t *args, op_error *err);

static json_t *op_version(const json_t *args, op_error *err) {
  (void)args;
  (void)err;
  return json_string(ebp_openssl_version());
}

static json_t *op_hqc_set_enabled(const json_t *args, op_error *err) {
  (void)err;
  ebp_set_experimental_hqc_enabled(arg_bool(args, "enabled", 0));
  return json_null();
}

/* Takes ownership of identity. */
static json_t *register_and_describe(ebp_identity *identity, op_error *err) {
  json_t *pub = identity_public(identity);
  int64_t id;
  if (!pub) {
    ebp_identity_free(identity);
    err->code = "operation_failed";
    err->message = "public data export failed";
    return NULL;
  }
  id = register_identity(identity);
  if (!id) {
    json_decref(pub);
    err->code = "operation_failed";
    err->message = "out of memory";
    return NULL;
  }
  return json_pack("{s:I,s:o}", "handle", (json_int_t)id, "public", pub);
}

static json_t *op_identity_create(const json_t *args, op_error *err) {
  ebp_identity *identity = NULL;
  int sign = signing_algorithm(arg_cstring(args, "signingKeyType"));
  int kem = kem_algorithm(arg_cstring(args, "encryptionKeyType"));
  if (!sign || !kem) FAIL("invalid_args", "unsupported key types");
  if (!ebp_identity_create_variants(sign, kem, NULL, 0, NULL, 0, &identity)) FAIL("operation_failed", "identity creation failed");
  return register_and_describe(identity, err);
done:
  return NULL;
}

static int seed_from_mnemonic(const json_t *args, uint8_t seed[64]) {
  size_t phrase_len = 0, pass_len = 0;
  const char *phrase = arg_string(args, "mnemonic", &phrase_len);
  const char *passphrase = arg_string(args, "passphrase", &pass_len);
  if (!phrase) return 0;
  if (!passphrase) {
    passphrase = "";
    pass_len = 0;
  }
  return ebp_mnemonic_to_seed((const uint8_t *)phrase, phrase_len, (const uint8_t *)passphrase, pass_len, seed);
}

static int hd_args(const json_t *args, json_int_t *profile, json_int_t *account, json_int_t *change) {
  return arg_int(args, "profile", profile) && *profile >= 0 && *profile <= 5 &&
         arg_int(args, "account", account) && *account >= 0 && *account < 0x80000000LL &&
         arg_int(args, "change", change) && (*change == 0 || *change == 1);
}

static json_t *op_identity_from_mnemonic(const json_t *args, op_error *err) {
  uint8_t seed[64] = {0};
  ebp_identity *identity = NULL;
  json_int_t profile, account, change, index;
  json_t *result = NULL;
  if (!hd_args(args, &profile, &account, &change) || !arg_int(args, "index", &index) || index < 0 || index >= 0x80000000LL)
    FAIL("invalid_args", "invalid HD path");
  if (!seed_from_mnemonic(args, seed)) FAIL("invalid_args", "invalid mnemonic");
  if (!ebp_identity_from_hd_seed(seed, sizeof(seed), (int)profile, (uint32_t)account, (int)change, (uint32_t)index, &identity))
    FAIL("operation_failed", "HD derivation failed");
  result = register_and_describe(identity, err);
done:
  OPENSSL_cleanse(seed, sizeof(seed));
  return result;
}

static json_t *op_hd_fingerprints(const json_t *args, op_error *err) {
  uint8_t seed[64] = {0};
  json_int_t profile, account, change;
  const json_t *indices = json_object_get(args, "indices");
  json_t *result = NULL, *out = NULL;
  if (!hd_args(args, &profile, &account, &change) || !json_is_array(indices)) FAIL("invalid_args", "invalid HD path");
  if (!seed_from_mnemonic(args, seed)) FAIL("invalid_args", "invalid mnemonic");
  out = json_array();
  if (!out) FAIL("operation_failed", "out of memory");
  for (size_t i = 0; i < json_array_size(indices); i++) {
    const json_t *value = json_array_get(indices, i);
    ebp_identity *identity = NULL;
    json_t *pub;
    json_int_t index = json_is_integer(value) ? json_integer_value(value) : -1;
    if (index < 0 || index >= 0x80000000LL) FAIL("invalid_args", "invalid HD index");
    if (!ebp_identity_from_hd_seed(seed, sizeof(seed), (int)profile, (uint32_t)account, (int)change, (uint32_t)index, &identity))
      FAIL("operation_failed", "HD derivation failed");
    pub = identity_public(identity);
    ebp_identity_free(identity);
    if (!pub || json_array_append(out, json_object_get(pub, "fingerprint")) != 0) {
      json_decref(pub);
      FAIL("operation_failed", "HD derivation failed");
    }
    json_decref(pub);
  }
  result = out;
  out = NULL;
done:
  json_decref(out);
  OPENSSL_cleanse(seed, sizeof(seed));
  return result;
}

static json_t *op_identity_read_public(const json_t *args, op_error *err) {
  size_t len = 0;
  const char *storage = arg_string(args, "storage", &len);
  ebp_identity *identity = NULL;
  json_t *pub;
  (void)err;
  if (!storage || !ebp_identity_load((const uint8_t *)storage, len, NULL, 0, 0, &identity)) return json_null();
  pub = identity_public(identity);
  ebp_identity_free(identity);
  return pub ? pub : json_null();
}

static int storage_has_ciphertext(const char *storage, size_t len) {
  json_t *root = json_loadb(storage, len, JSON_REJECT_DUPLICATES | JSON_ALLOW_NUL, NULL);
  int ok = json_is_object(root) && json_is_string(json_object_get(root, "encrypted")) &&
           json_is_object(json_object_get(root, "public"));
  json_decref(root);
  return ok;
}

static json_t *op_identity_load(const json_t *args, op_error *err) {
  size_t len = 0, key_len = 0;
  const char *storage = arg_string(args, "storage", &len);
  uint8_t *key = NULL;
  ebp_identity *identity = NULL;
  json_t *result = NULL;
  if (!storage || !arg_base64(args, "key", &key, &key_len) || key_len != 32) FAIL("invalid_args", "storage and 32-byte key are required");
  if (!ebp_identity_load_with_key((const uint8_t *)storage, len, key, &identity)) {
    if (!storage_has_ciphertext(storage, len)) FAIL("storage_format", "Invalid identity storage");
    if (!ebp_identity_storage_unlocks((const uint8_t *)storage, len, key)) FAIL("auth_failed", "Decryption failed");
    FAIL("storage_format", "Encrypted private identity data is invalid");
  }
  result = register_and_describe(identity, err);
done:
  if (key) ebp_secure_free(key, key_len);
  return result;
}

static json_t *op_identity_release(const json_t *args, op_error *err) {
  json_int_t id;
  if (!arg_int(args, "handle", &id)) {
    err->code = "invalid_args";
    err->message = "handle is required";
    return NULL;
  }
  release_handle((int64_t)id, 0);
  return json_null();
}

static json_t *op_identity_release_all(const json_t *args, op_error *err) {
  (void)args;
  (void)err;
  release_handle(0, 1);
  return json_null();
}

static json_t *op_identity_public(const json_t *args, op_error *err) {
  handle_entry *entry = acquire_arg_handle(args, err);
  json_t *result;
  if (!entry) return NULL;
  result = identity_public(entry->identity);
  release_acquired(entry);
  if (!result) {
    err->code = "operation_failed";
    err->message = "public export failed";
  }
  return result;
}

static json_t *op_identity_public_export(const json_t *args, op_error *err) {
  handle_entry *entry = acquire_arg_handle(args, err);
  uint8_t *text = NULL;
  size_t len = 0;
  json_t *result = NULL;
  if (!entry) return NULL;
  if (!ebp_identity_public_export(entry->identity, arg_bool(args, "includeSigningKey", 1), arg_bool(args, "includeEncryptionKey", 1),
                                  arg_bool(args, "includeDetails", 1), &text, &len))
    FAIL("invalid_args", "Public export must include at least one public key");
  result = parse_owned_json(text, len);
  text = NULL;
  if (!result) FAIL("operation_failed", "public export failed");
done:
  free(text);
  release_acquired(entry);
  return result;
}

static json_t *op_identity_store(const json_t *args, op_error *err) {
  handle_entry *entry = NULL;
  uint8_t *key = NULL, *salt = NULL, *out = NULL;
  size_t key_len = 0, salt_len = 0, out_len = 0;
  json_t *result = NULL;
  if (!arg_base64(args, "key", &key, &key_len) || key_len != 32 || !arg_base64(args, "salt", &salt, &salt_len) || salt_len != 16)
    FAIL("invalid_args", "32-byte key and 16-byte salt are required");
  if (!(entry = acquire_arg_handle(args, err))) goto done;
  if (!ebp_identity_store_with_key(entry->identity, key, salt, &out, &out_len)) FAIL("operation_failed", "identity storage failed");
  result = string_from_buffer(out, out_len);
  out = NULL;
done:
  release_acquired(entry);
  if (key) ebp_secure_free(key, key_len);
  free(salt);
  free(out);
  return result;
}

static json_t *op_identity_sign(const json_t *args, op_error *err) {
  handle_entry *entry = NULL;
  size_t message_len = 0, salt_len = 0, sig_len = 0;
  const char *message = arg_string(args, "message", &message_len);
  const char *salt = arg_string(args, "salt", &salt_len);
  int purpose = purpose_code(arg_cstring(args, "purpose"));
  uint8_t *signature = NULL;
  json_t *result = NULL;
  if (!message || !purpose) FAIL("invalid_args", "message and purpose are required");
  if (!(entry = acquire_arg_handle(args, err))) goto done;
  if (!ebp_identity_sign(entry->identity, purpose, (const uint8_t *)message, message_len, (const uint8_t *)(salt ? salt : ""),
                         salt ? salt_len : 0, &signature, &sig_len))
    FAIL("operation_failed", "signing failed");
  result = base64_from_buffer(signature, sig_len);
done:
  release_acquired(entry);
  free(signature);
  return result;
}

static json_t *verify_with(const ebp_identity *identity, const json_t *args, op_error *err) {
  size_t message_len = 0, salt_len = 0, sig_len = 0;
  const char *message = arg_string(args, "message", &message_len);
  const char *salt = arg_string(args, "salt", &salt_len);
  int purpose = purpose_code(arg_cstring(args, "purpose"));
  uint8_t *signature = NULL;
  int ok;
  if (!message || !purpose) {
    err->code = "invalid_args";
    err->message = "message and purpose are required";
    return NULL;
  }
  if (!arg_base64(args, "signature", &signature, &sig_len) || sig_len == 0) {
    free(signature);
    return json_false();
  }
  ok = ebp_identity_verify(identity, purpose, (const uint8_t *)message, message_len, (const uint8_t *)(salt ? salt : ""),
                           salt ? salt_len : 0, signature, sig_len);
  free(signature);
  return json_boolean(ok);
}

static json_t *op_identity_verify(const json_t *args, op_error *err) {
  handle_entry *entry = acquire_arg_handle(args, err);
  json_t *result;
  if (!entry) return NULL;
  result = verify_with(entry->identity, args, err);
  release_acquired(entry);
  return result;
}

static json_t *op_external_verify(const json_t *args, op_error *err) {
  ebp_identity *identity = external_identity(json_object_get(args, "identity"));
  json_t *result;
  if (!identity) return json_false();
  result = verify_with(identity, args, err);
  ebp_identity_free(identity);
  return result;
}

static json_t *op_external_encrypt(const json_t *args, op_error *err) {
  ebp_identity *recipient = external_identity(json_object_get(args, "recipient"));
  size_t message_len = 0, out_len = 0;
  const char *message = arg_string(args, "message", &message_len);
  uint8_t *out = NULL;
  json_t *result = NULL;
  if (!recipient) FAIL("invalid_args", "invalid recipient identity");
  if (!message) FAIL("invalid_args", "message is required");
  if (!ebp_identity_kem_encrypt(recipient, (const uint8_t *)message, message_len, &out, &out_len)) FAIL("operation_failed", "encryption failed");
  result = hex_from_buffer(out, out_len);
done:
  ebp_identity_free(recipient);
  free(out);
  return result;
}

static json_t *op_identity_decrypt(const json_t *args, op_error *err) {
  handle_entry *entry = NULL;
  uint8_t *ciphertext = NULL, *plain = NULL;
  size_t ct_len = 0, plain_len = 0;
  json_t *result = NULL;
  if (!arg_hex(args, "ciphertext", &ciphertext, &ct_len)) FAIL("invalid_args", "invalid ciphertext encoding");
  if (!(entry = acquire_arg_handle(args, err))) goto done;
  if (!ebp_identity_kem_decrypt(entry->identity, ciphertext, ct_len, &plain, &plain_len)) FAIL("operation_failed", "decryption failed");
  result = base64_from_buffer(plain, plain_len);
done:
  release_acquired(entry);
  free(ciphertext);
  if (plain) ebp_secure_free(plain, plain_len);
  return result;
}

static json_t *op_identity_sign_encrypt(const json_t *args, op_error *err) {
  handle_entry *entry = NULL;
  ebp_identity *recipient = external_identity(json_object_get(args, "recipient"));
  size_t message_len = 0, out_len = 0;
  const char *message = arg_string(args, "message", &message_len);
  uint8_t *out = NULL;
  json_t *result = NULL;
  if (!recipient) FAIL("invalid_args", "invalid recipient identity");
  if (!message) FAIL("invalid_args", "message is required");
  if (!(entry = acquire_arg_handle(args, err))) goto done;
  if (!ebp_identity_sign_encrypt(entry->identity, recipient, (const uint8_t *)message, message_len, &out, &out_len))
    FAIL("operation_failed", "sign and encrypt failed");
  result = hex_from_buffer(out, out_len);
done:
  release_acquired(entry);
  ebp_identity_free(recipient);
  free(out);
  return result;
}

static json_t *op_identity_sign_encrypt_many(const json_t *args, op_error *err) {
  handle_entry *entry = NULL;
  const json_t *recipients_json = json_object_get(args, "recipients");
  const json_t *manifest = json_object_get(args, "attachmentManifest");
  size_t message_len = 0, count, out_len = 0, key_len = 0;
  const char *message = arg_string(args, "message", &message_len);
  ebp_identity **recipients = NULL;
  uint8_t *out = NULL, *content_key = NULL;
  char *manifest_text = NULL;
  json_t *result = NULL;
  if (!json_is_array(recipients_json) || !(count = json_array_size(recipients_json))) FAIL("invalid_args", "at least one recipient is required");
  if (!message) FAIL("invalid_args", "message is required");
  if (json_object_get(args, "contentKey") && (!arg_hex(args, "contentKey", &content_key, &key_len) || key_len != 32))
    FAIL("invalid_args", "content key must be 32 bytes");
  manifest_text = json_dumps(json_is_array(manifest) ? manifest : json_array(), JSON_COMPACT);
  recipients = calloc(count, sizeof(*recipients));
  if (!manifest_text || !recipients) FAIL("operation_failed", "out of memory");
  for (size_t i = 0; i < count; i++) {
    if (!(recipients[i] = external_identity(json_array_get(recipients_json, i)))) FAIL("invalid_args", "invalid recipient identity");
  }
  if (!(entry = acquire_arg_handle(args, err))) goto done;
  if (!ebp_identity_sign_encrypt_many(entry->identity, (const ebp_identity *const *)recipients, count, (const uint8_t *)message,
                                      message_len, (const uint8_t *)manifest_text, strlen(manifest_text), content_key, &out, &out_len))
    FAIL("operation_failed", "multi-recipient encryption failed");
  result = parse_owned_json(out, out_len);
  out = NULL;
  if (!result) FAIL("operation_failed", "multi-recipient encryption failed");
done:
  release_acquired(entry);
  if (recipients) {
    for (size_t i = 0; i < count; i++) ebp_identity_free(recipients[i]);
    free(recipients);
  }
  if (content_key) ebp_secure_free(content_key, key_len);
  if (out) ebp_secure_free(out, out_len);
  free(manifest_text);
  return result;
}

static json_t *op_identity_decrypt_verify(const json_t *args, op_error *err) {
  handle_entry *entry = NULL;
  ebp_identity *sender = external_identity(json_object_get(args, "sender"));
  uint8_t *ciphertext = NULL, *message = NULL;
  size_t ct_len = 0, message_len = 0;
  int verified = 0;
  json_t *result = NULL;
  if (!sender) FAIL("invalid_args", "invalid sender identity");
  if (!arg_hex(args, "ciphertext", &ciphertext, &ct_len)) FAIL("invalid_args", "invalid ciphertext encoding");
  if (!(entry = acquire_arg_handle(args, err))) goto done;
  if (!ebp_identity_decrypt_verify(entry->identity, sender, ciphertext, ct_len, &message, &message_len, &verified))
    FAIL("operation_failed", "decryption failed");
  result = json_pack("{s:s%,s:b,s:s}", "message", message ? (const char *)message : "", message_len, "verified", verified,
                     "verifyStatus", verified ? "valid" : "invalid");
  if (!result) FAIL("operation_failed", "decrypted message is not valid UTF-8");
done:
  release_acquired(entry);
  ebp_identity_free(sender);
  free(ciphertext);
  if (message) ebp_secure_free(message, message_len);
  return result;
}

static json_t *op_identity_decrypt_verify_many(const json_t *args, op_error *err) {
  handle_entry *entry = NULL;
  ebp_identity *sender = external_identity(json_object_get(args, "sender"));
  const json_t *payload = json_object_get(args, "payload");
  char *payload_text = NULL;
  uint8_t *out = NULL;
  size_t out_len = 0;
  json_t *result = NULL;
  if (!sender) FAIL("invalid_args", "invalid sender identity");
  if (!json_is_object(payload) || !(payload_text = json_dumps(payload, JSON_COMPACT))) FAIL("invalid_args", "payload is required");
  if (!(entry = acquire_arg_handle(args, err))) goto done;
  if (!ebp_identity_decrypt_verify_many(entry->identity, sender, (const uint8_t *)payload_text, strlen(payload_text), &out, &out_len))
    FAIL("operation_failed", "decryption failed");
  result = parse_owned_json(out, out_len);
  out = NULL;
  if (!result) FAIL("operation_failed", "decryption failed");
done:
  release_acquired(entry);
  ebp_identity_free(sender);
  free(payload_text);
  if (out) ebp_secure_free(out, out_len);
  return result;
}

static json_t *op_identity_attach_detail(const json_t *args, op_error *err) {
  handle_entry *entry = NULL;
  size_t path_len = 0, detail_len = 0;
  const char *path = arg_string(args, "path", &path_len);
  const char *detail = arg_string(args, "detail", &detail_len);
  json_int_t timestamp;
  json_t *result = NULL;
  if (!path || !detail || !arg_int(args, "timestamp", &timestamp)) FAIL("invalid_args", "path, detail, and timestamp are required");
  if (!(entry = acquire_arg_handle(args, err))) goto done;
  if (!ebp_identity_attach_detail(entry->identity, (const uint8_t *)path, path_len, (const uint8_t *)detail, detail_len, timestamp))
    FAIL("operation_failed", "detail attach failed");
  result = identity_public(entry->identity);
done:
  release_acquired(entry);
  return result;
}

static json_t *op_identity_create_detail_proof(const json_t *args, op_error *err) {
  handle_entry *entry = NULL;
  size_t path_len = 0, detail_len = 0, proof_len = 0;
  const char *path = arg_string(args, "path", &path_len);
  const char *detail = arg_string(args, "detail", &detail_len);
  json_int_t timestamp;
  uint8_t *proof = NULL;
  json_t *result = NULL, *pub;
  if (!path || !detail || !arg_int(args, "timestamp", &timestamp)) FAIL("invalid_args", "path, detail, and timestamp are required");
  if (!(entry = acquire_arg_handle(args, err))) goto done;
  if (!ebp_identity_create_detail_proof(entry->identity, (const uint8_t *)path, path_len, (const uint8_t *)detail, detail_len, timestamp,
                                        arg_bool(args, "advanceNonce", 1), &proof, &proof_len))
    FAIL("operation_failed", "detail proof failed");
  pub = identity_public(entry->identity);
  if (pub) result = json_pack("{s:s%,s:o}", "proof", (const char *)proof, proof_len, "public", pub);
done:
  release_acquired(entry);
  free(proof);
  return result;
}

static json_t *op_identity_remove_detail(const json_t *args, op_error *err) {
  handle_entry *entry = NULL;
  size_t path_len = 0;
  const char *path = arg_string(args, "path", &path_len);
  json_t *result = NULL;
  if (!path) FAIL("invalid_args", "path is required");
  if (!(entry = acquire_arg_handle(args, err))) goto done;
  if (!ebp_identity_remove_detail(entry->identity, (const uint8_t *)path, path_len)) FAIL("operation_failed", "detail removal failed");
  result = identity_public(entry->identity);
done:
  release_acquired(entry);
  return result;
}

static json_t *op_identity_get_detail(const json_t *args, op_error *err) {
  handle_entry *entry = NULL;
  size_t path_len = 0, out_len = 0;
  const char *path = arg_string(args, "path", &path_len);
  uint8_t *out = NULL;
  json_t *result = NULL;
  if (!path) FAIL("invalid_args", "path is required");
  if (!(entry = acquire_arg_handle(args, err))) goto done;
  if (ebp_identity_get_detail(entry->identity, (const uint8_t *)path, path_len, &out, &out_len)) {
    result = string_from_buffer(out, out_len);
    out = NULL;
  } else {
    result = json_null();
  }
done:
  release_acquired(entry);
  free(out);
  return result;
}

static json_t *op_identity_revoke(const json_t *args, op_error *err) {
  handle_entry *entry = NULL;
  size_t target_len = 0, reason_len = 0, cert_len = 0;
  const char *type = arg_cstring(args, "type");
  const char *target = arg_string(args, "target", &target_len);
  const char *reason = arg_string(args, "reason", &reason_len);
  json_int_t timestamp;
  uint8_t *cert = NULL;
  json_t *result = NULL, *pub;
  int kind = type && strcmp(type, "detail") == 0 ? 1 : type && strcmp(type, "identity") == 0 ? 2 : 0;
  if (!kind || !arg_int(args, "timestamp", &timestamp) || (kind == 1 && !target)) FAIL("invalid_args", "invalid revocation request");
  if (!(entry = acquire_arg_handle(args, err))) goto done;
  if (kind == 2 && ebp_identity_is_revoked(entry->identity)) FAIL("already_revoked", "Identity is already revoked");
  if (!ebp_identity_revoke(entry->identity, kind, kind == 1 ? (const uint8_t *)target : NULL, kind == 1 ? target_len : 0,
                           (const uint8_t *)reason, reason ? reason_len : 0, timestamp, &cert, &cert_len))
    FAIL("operation_failed", kind == 1 ? "Detail not found" : "revocation failed");
  pub = identity_public(entry->identity);
  if (pub) result = json_pack("{s:s%,s:o}", "certificate", (const char *)cert, cert_len, "public", pub);
done:
  release_acquired(entry);
  free(cert);
  return result;
}

static json_t *op_identity_emergency_revocation(const json_t *args, op_error *err) {
  handle_entry *entry = NULL;
  size_t reason_len = 0, cert_len = 0;
  const char *reason = arg_string(args, "reason", &reason_len);
  json_int_t timestamp;
  uint8_t *cert = NULL;
  json_t *result = NULL;
  if (!reason) {
    reason = "Emergency revocation certificate";
    reason_len = strlen(reason);
  }
  if (!arg_int(args, "timestamp", &timestamp)) FAIL("invalid_args", "timestamp is required");
  if (!(entry = acquire_arg_handle(args, err))) goto done;
  if (!ebp_revocation_create(entry->identity, 2, EMERGENCY_NONCE_BASE, timestamp, (const uint8_t *)reason, reason_len, NULL, 0, &cert,
                             &cert_len))
    FAIL("operation_failed", "emergency revocation failed");
  result = string_from_buffer(cert, cert_len);
  cert = NULL;
done:
  release_acquired(entry);
  free(cert);
  return result;
}

static json_t *op_mnemonic_generate(const json_t *args, op_error *err) {
  json_int_t strength = 256;
  uint8_t entropy[32];
  uint8_t *phrase = NULL;
  size_t phrase_len = 0;
  json_t *result = NULL;
  if (json_object_get(args, "strength") && !arg_int(args, "strength", &strength)) FAIL("invalid_args", "invalid strength");
  if (strength != 128 && strength != 160 && strength != 192 && strength != 224 && strength != 256) FAIL("invalid_args", "invalid strength");
  if (RAND_bytes(entropy, (int)(strength / 8)) != 1 || !ebp_entropy_to_mnemonic(entropy, (size_t)(strength / 8), &phrase, &phrase_len))
    FAIL("operation_failed", "mnemonic generation failed");
  result = json_stringn((const char *)phrase, phrase_len);
done:
  OPENSSL_cleanse(entropy, sizeof(entropy));
  if (phrase) ebp_secure_free(phrase, phrase_len);
  return result;
}

static json_t *op_mnemonic_validate(const json_t *args, op_error *err) {
  size_t len = 0, entropy_len = 0;
  const char *phrase = arg_string(args, "mnemonic", &len);
  uint8_t *entropy = NULL;
  int ok;
  (void)err;
  if (!phrase) return json_false();
  ok = ebp_mnemonic_to_entropy((const uint8_t *)phrase, len, &entropy, &entropy_len);
  if (entropy) ebp_secure_free(entropy, entropy_len);
  return json_boolean(ok);
}

static json_t *op_hierarchy_unsigned(const json_t *args, op_error *err) {
  const char *master = arg_cstring(args, "masterFingerprint");
  const char *child = arg_cstring(args, "childFingerprint");
  size_t context_len = 0, salt_len = 0, out_len = 0;
  const char *context = arg_string(args, "context", &context_len);
  const char *salt = arg_string(args, "salt", &salt_len);
  json_int_t timestamp, expiry;
  uint8_t *out = NULL;
  json_t *result = NULL;
  if (!master || !child || !salt || !arg_int(args, "timestamp", &timestamp) || !arg_int(args, "expiry", &expiry) || timestamp < 0 ||
      expiry < 0)
    FAIL("invalid_args", "invalid hierarchy certificate fields");
  if (!ebp_hierarchy_unsigned(master, child, (uint64_t)timestamp, (uint64_t)expiry, (const uint8_t *)(context ? context : ""),
                              context ? context_len : 0, (const uint8_t *)salt, salt_len, &out, &out_len))
    FAIL("invalid_args", "invalid hierarchy certificate fields");
  result = parse_owned_json(out, out_len);
done:
  return result;
}

static json_t *hierarchy_record_op(const json_t *args, op_error *err,
                                   int (*fn)(const uint8_t *, size_t, uint8_t **, size_t *), int returns_json) {
  const json_t *cert = json_object_get(args, "certificate");
  char *text = NULL;
  uint8_t *out = NULL;
  size_t out_len = 0;
  json_t *result = NULL;
  if (!json_is_object(cert) || !(text = json_dumps(cert, JSON_COMPACT))) FAIL("invalid_args", "certificate is required");
  if (!fn((const uint8_t *)text, strlen(text), &out, &out_len)) FAIL("invalid_args", "invalid hierarchy certificate");
  result = returns_json ? parse_owned_json(out, out_len) : string_from_buffer(out, out_len);
  out = NULL;
done:
  free(text);
  free(out);
  return result;
}

static json_t *op_hierarchy_signature_payload(const json_t *args, op_error *err) {
  return hierarchy_record_op(args, err, ebp_hierarchy_signature_payload, 0);
}

static json_t *op_hierarchy_encode(const json_t *args, op_error *err) {
  return hierarchy_record_op(args, err, ebp_hierarchy_encode, 0);
}

static json_t *hierarchy_decode_op(const json_t *args, int draft) {
  size_t len = 0, out_len = 0;
  const char *hex = arg_string(args, "encoded", &len);
  uint8_t *out = NULL;
  int ok;
  if (!hex || !len) return json_null();
  ok = draft ? ebp_hierarchy_decode_draft((const uint8_t *)hex, len, &out, &out_len)
             : ebp_hierarchy_decode((const uint8_t *)hex, len, &out, &out_len);
  if (!ok) return json_null();
  json_t *result = parse_owned_json(out, out_len);
  return result ? result : json_null();
}

static json_t *op_hierarchy_decode(const json_t *args, op_error *err) {
  (void)err;
  return hierarchy_decode_op(args, 0);
}

static json_t *op_hierarchy_decode_draft(const json_t *args, op_error *err) {
  (void)err;
  return hierarchy_decode_op(args, 1);
}

static json_t *aes_gcm(const json_t *args, op_error *err, int encrypt) {
  uint8_t *key = NULL, *iv = NULL, *input = NULL, *out = NULL;
  size_t key_len = 0, iv_len = 0, input_len = 0;
  int len = 0, final_len = 0;
  EVP_CIPHER_CTX *ctx = NULL;
  json_t *result = NULL;
  if (!arg_base64(args, "key", &key, &key_len) || key_len != 32 || !arg_base64(args, "iv", &iv, &iv_len) || iv_len != 12 ||
      !arg_base64(args, "data", &input, &input_len) || input_len > 0x7fffffff - 16 || (!encrypt && input_len < 16))
    FAIL("invalid_args", "invalid AES-GCM arguments");
  out = malloc(input_len + 16);
  ctx = EVP_CIPHER_CTX_new();
  if (!out || !ctx) FAIL("operation_failed", "out of memory");
  if (encrypt) {
    if (EVP_EncryptInit_ex(ctx, EVP_aes_256_gcm(), NULL, key, iv) != 1 ||
        EVP_EncryptUpdate(ctx, out, &len, input, (int)input_len) != 1 || EVP_EncryptFinal_ex(ctx, out + len, &final_len) != 1 ||
        EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_GET_TAG, 16, out + len + final_len) != 1)
      FAIL("operation_failed", "encryption failed");
    result = base64_from_buffer(out, (size_t)(len + final_len + 16));
  } else {
    size_t body = input_len - 16;
    if (EVP_DecryptInit_ex(ctx, EVP_aes_256_gcm(), NULL, key, iv) != 1 ||
        EVP_DecryptUpdate(ctx, out, &len, input, (int)body) != 1 ||
        EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_TAG, 16, input + body) != 1 ||
        EVP_DecryptFinal_ex(ctx, out + len, &final_len) != 1)
      FAIL("auth_failed", "Decryption failed");
    result = base64_from_buffer(out, (size_t)(len + final_len));
  }
done:
  EVP_CIPHER_CTX_free(ctx);
  if (key) ebp_secure_free(key, key_len);
  free(iv);
  if (input) ebp_secure_free(input, input_len);
  if (out) ebp_secure_free(out, input_len + 16);
  return result;
}

static json_t *op_aes_gcm_encrypt(const json_t *args, op_error *err) { return aes_gcm(args, err, 1); }
static json_t *op_aes_gcm_decrypt(const json_t *args, op_error *err) { return aes_gcm(args, err, 0); }

static const struct {
  const char *name;
  op_fn fn;
} kOps[] = {
  {"version", op_version},
  {"hqc.setEnabled", op_hqc_set_enabled},
  {"identity.create", op_identity_create},
  {"identity.fromMnemonic", op_identity_from_mnemonic},
  {"hd.fingerprints", op_hd_fingerprints},
  {"identity.readPublic", op_identity_read_public},
  {"identity.load", op_identity_load},
  {"identity.release", op_identity_release},
  {"identity.releaseAll", op_identity_release_all},
  {"identity.public", op_identity_public},
  {"identity.publicExport", op_identity_public_export},
  {"identity.store", op_identity_store},
  {"identity.sign", op_identity_sign},
  {"identity.verify", op_identity_verify},
  {"identity.decrypt", op_identity_decrypt},
  {"identity.signEncrypt", op_identity_sign_encrypt},
  {"identity.signEncryptMany", op_identity_sign_encrypt_many},
  {"identity.decryptVerify", op_identity_decrypt_verify},
  {"identity.decryptVerifyMany", op_identity_decrypt_verify_many},
  {"identity.attachDetail", op_identity_attach_detail},
  {"identity.createDetailProof", op_identity_create_detail_proof},
  {"identity.removeDetail", op_identity_remove_detail},
  {"identity.getDetail", op_identity_get_detail},
  {"identity.revoke", op_identity_revoke},
  {"identity.emergencyRevocation", op_identity_emergency_revocation},
  {"external.verify", op_external_verify},
  {"external.encrypt", op_external_encrypt},
  {"mnemonic.generate", op_mnemonic_generate},
  {"mnemonic.validate", op_mnemonic_validate},
  {"hierarchy.unsigned", op_hierarchy_unsigned},
  {"hierarchy.signaturePayload", op_hierarchy_signature_payload},
  {"hierarchy.encode", op_hierarchy_encode},
  {"hierarchy.decode", op_hierarchy_decode},
  {"hierarchy.decodeDraft", op_hierarchy_decode_draft},
  {"aesGcm.encrypt", op_aes_gcm_encrypt},
  {"aesGcm.decrypt", op_aes_gcm_decrypt},
};

/* Returns a malloc'd UTF-8 JSON response; never NULL unless allocation fails. */
char *ebp_core_dispatch(const char *request, size_t request_len) {
  json_t *req = json_loadb(request, request_len, JSON_REJECT_DUPLICATES | JSON_ALLOW_NUL, NULL);
  const char *op = req ? arg_cstring(req, "op") : NULL;
  const json_t *args = req ? json_object_get(req, "args") : NULL;
  op_error err = {"unknown_op", "unknown operation"};
  json_t *value = NULL, *response;
  char *text;
  int found = 0;
  if (!op || (args && !json_is_object(args))) {
    err.code = "invalid_args";
    err.message = "malformed request";
  } else {
    json_t *empty = args ? NULL : json_object();
    for (size_t i = 0; i < sizeof(kOps) / sizeof(kOps[0]); i++) {
      if (strcmp(kOps[i].name, op) == 0) {
        err.code = "operation_failed";
        err.message = "operation failed";
        value = kOps[i].fn(args ? args : empty, &err);
        found = 1;
        break;
      }
    }
    json_decref(empty);
  }
  (void)found;
  if (value) {
    response = json_pack("{s:b,s:o}", "ok", 1, "value", value);
  } else {
    response = json_pack("{s:b,s:s,s:s}", "ok", 0, "error", err.code, "message", err.message);
  }
  text = response ? json_dumps(response, JSON_COMPACT | JSON_ENCODE_ANY) : NULL;
  json_decref(response);
  json_decref(req);
  return text;
}

JNIEXPORT jbyteArray JNICALL Java_com_mobile_ebpcore_EbpNativeCoreJni_nativeCall(JNIEnv *env, jclass cls, jbyteArray request) {
  jsize len;
  jbyte *bytes;
  char *response;
  jbyteArray out;
  (void)cls;
  if (!request) return NULL;
  len = (*env)->GetArrayLength(env, request);
  bytes = (*env)->GetByteArrayElements(env, request, NULL);
  if (!bytes) return NULL;
  response = ebp_core_dispatch((const char *)bytes, (size_t)len);
  OPENSSL_cleanse(bytes, (size_t)len);
  (*env)->ReleaseByteArrayElements(env, request, bytes, 0);
  if (!response) return NULL;
  size_t response_len = strlen(response);
  out = (*env)->NewByteArray(env, (jsize)response_len);
  if (out) (*env)->SetByteArrayRegion(env, out, 0, (jsize)response_len, (const jbyte *)response);
  OPENSSL_cleanse(response, response_len);
  free(response);
  return out;
}
