#include "ebp_core.h"
#include <stdint.h>
#include <string.h>
#include <stdlib.h>

static uint32_t polymod_step(uint32_t pre) {
    static const uint32_t gen[] = {0x3b6a57b2,0x26508e6d,0x1ea119fa,0x3d4233dd,0x2a1462b3};
    uint32_t top = pre >> 25, chk = (pre & 0x1ffffff) << 5;
    for (int i = 0; i < 5; i++) if ((top >> i) & 1) chk ^= gen[i];
    return chk;
}
static const char *fingerprint_hrp(int sphincs, int kem_algorithm) {
    if (sphincs != 0 && sphincs != 1) return NULL;
    if (kem_algorithm == EBP_HQC_5_V5_1) return sphincs ? "ebp_testsh" : "ebp_testdh";
    if (kem_algorithm == EBP_FRODOKEM_1344_SHAKE) return sphincs ? "ebpsf" : "ebpdf";
    if (kem_algorithm == EBP_ML_KEM_512 || kem_algorithm == EBP_ML_KEM_768 ||
        kem_algorithm == EBP_ML_KEM_1024) return sphincs ? "ebpsk" : "ebpdk";
    return NULL;
}

static int fingerprint_from_leaves(const char *hrp, const uint8_t signing_leaf[32],
                                    const uint8_t encryption_leaf[32], char *out) {
    static const char alphabet[] = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
    uint8_t leaves[64], root[32], words[52];
    uint32_t chk = 1, acc = 0; int bits = 0; size_t count = 0;
    if (!hrp || !out || !signing_leaf || !encryption_leaf) return 0;
    size_t hrp_len = strlen(hrp);
    memcpy(leaves,signing_leaf,32); memcpy(leaves+32,encryption_leaf,32);
    if (!ebp_sha256(leaves, sizeof(leaves), root)) return 0;
    for (size_t i = 0; i < sizeof(root); i++) {
        acc = (acc << 8) | root[i]; bits += 8;
        while (bits >= 5) { bits -= 5; words[count++] = (uint8_t)((acc >> bits) & 31); }
    }
    if (bits) words[count++] = (uint8_t)((acc << (5-bits)) & 31);
    for (size_t i=0; i<hrp_len; i++) chk = polymod_step(chk) ^ ((uint8_t)hrp[i] >> 5);
    chk = polymod_step(chk);
    for (size_t i=0; i<hrp_len; i++) chk = polymod_step(chk) ^ ((uint8_t)hrp[i] & 31);
    memcpy(out, hrp, hrp_len); out[hrp_len] = '1';
    char *body = out + hrp_len + 1;
    for (size_t i=0; i<count; i++) { chk = polymod_step(chk) ^ words[i]; body[i] = alphabet[words[i]]; }
    for (int i=0; i<6; i++) chk = polymod_step(chk);
    chk ^= 1;
    for (int i=0; i<6; i++) body[count+i] = alphabet[(chk >> (5*(5-i))) & 31];
    body[count+6] = '\0'; return 1;
}

int ebp_identity_fingerprint_from_leaves(int sphincs, const uint8_t signing_leaf[32],
                                          const uint8_t encryption_leaf[32], char out[65]) {
    return fingerprint_from_leaves(fingerprint_hrp(sphincs,EBP_ML_KEM_1024),signing_leaf,encryption_leaf,out);
}

int ebp_identity_fingerprint_from_leaves_variant(int sphincs, int kem_algorithm,
                                                  const uint8_t signing_leaf[32], const uint8_t encryption_leaf[32],
                                                  char out[EBP_FINGERPRINT_BUFFER_SIZE]) {
    return fingerprint_from_leaves(fingerprint_hrp(sphincs,kem_algorithm),signing_leaf,encryption_leaf,out);
}

static int fingerprint_from_keys(int sphincs, int kem_algorithm, const uint8_t *sign, size_t sign_len,
                                 const uint8_t *enc, size_t enc_len, char *out) {
    uint8_t sign_leaf[32], encryption_leaf[32];
    if (!out || !sign || !enc || !sign_len || !enc_len) return 0;
    if (kem_algorithm == EBP_HQC_5_V5_1) {
        if (enc_len != EBP_HQC_5_PUBLIC_KEY_LENGTH || (enc[enc_len-1] & 0xe0u)) return 0;
    } else if (enc_len == EBP_HQC_5_PUBLIC_KEY_LENGTH) return 0;
    if ((kem_algorithm == EBP_FRODOKEM_1344_SHAKE) !=
        (enc_len == EBP_FRODOKEM_PUBLIC_KEY_LENGTH)) return 0;
    if (
        !ebp_sha256(sign,sign_len,sign_leaf) || !ebp_sha256(enc,enc_len,encryption_leaf)) return 0;
    return fingerprint_from_leaves(fingerprint_hrp(sphincs,kem_algorithm),sign_leaf,encryption_leaf,out);
}

int ebp_identity_fingerprint(int sphincs, const uint8_t *sign, size_t sign_len,
                             const uint8_t *enc, size_t enc_len, char out[65]) {
    return fingerprint_from_keys(sphincs,EBP_ML_KEM_1024,sign,sign_len,enc,enc_len,out);
}

int ebp_identity_fingerprint_variant(int sphincs, int kem_algorithm, const uint8_t *sign, size_t sign_len,
                                     const uint8_t *enc, size_t enc_len, char out[EBP_FINGERPRINT_BUFFER_SIZE]) {
    return fingerprint_from_keys(sphincs,kem_algorithm,sign,sign_len,enc,enc_len,out);
}
int ebp_fingerprint_decode(const char *fingerprint, int *sphincs, uint8_t root[32]) {
    static const char alphabet[]="qpzry9x8gf2tvdw0s3jn54khce6mua7l";
    uint32_t chk=1,acc=0; int bits=0,profile; size_t count=0;
    if (!fingerprint || !sphincs || !root) return 0;
    size_t length = strlen(fingerprint), hrp_len;
    if (length == 64 && fingerprint[5] == '1') hrp_len = 5;
    else if (length == 69 && fingerprint[10] == '1') hrp_len = 10;
    else return 0;
    if (hrp_len == 5 && (!memcmp(fingerprint,"ebpdk",5) || !memcmp(fingerprint,"ebpdf",5))) profile=0;
    else if (hrp_len == 5 && (!memcmp(fingerprint,"ebpsk",5) || !memcmp(fingerprint,"ebpsf",5))) profile=1;
    else if (hrp_len == 10 && !memcmp(fingerprint,"ebp_testdh",10)) profile=0;
    else if (hrp_len == 10 && !memcmp(fingerprint,"ebp_testsh",10)) profile=1;
    else return 0;
    for (size_t i=0;i<hrp_len;i++) chk=polymod_step(chk)^((uint8_t)fingerprint[i]>>5);
    chk=polymod_step(chk);
    for (size_t i=0;i<hrp_len;i++) chk=polymod_step(chk)^((uint8_t)fingerprint[i]&31);
    for (size_t i=hrp_len+1;i<length;i++) {
        const char *p=strchr(alphabet,fingerprint[i]); unsigned value;
        if (!p || !fingerprint[i]) return 0;
        value=(unsigned)(p-alphabet); chk=polymod_step(chk)^value;
        if (i<length-6) {
            acc=(acc<<5)|value; bits+=5;
            if (bits>=8) { bits-=8; if (count>=32) return 0; root[count++]=(uint8_t)(acc>>bits); }
        }
    }
    if (chk!=1 || count!=32 || bits!=4 || (acc&15u)!=0) return 0;
    *sphincs=profile; return 1;
}
int ebp_short_fingerprint(const uint8_t *fingerprint, size_t len, uint8_t **out, size_t *out_len) {
    uint8_t *copy; size_t n;
    if (!out || !out_len) return 0;
    *out=NULL; *out_len=0;
    if (!fingerprint && len) return 0;
    for (size_t i=0;i<len;i++) if (fingerprint[i]>0x7f) return 0;
    n=len<25?len:27; copy=malloc(n?n:1); if (!copy) return 0;
    if (len<25) { if (len) memcpy(copy,fingerprint,len); }
    else { memcpy(copy,fingerprint,12); memcpy(copy+12,"\xe2\x80\xa6",3); memcpy(copy+15,fingerprint+len-12,12); }
    *out=copy; *out_len=n; return 1;
}
