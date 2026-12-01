/********************************************************************************************
* FrodoKEM: Learning with Errors Key Encapsulation
*
* Abstract: functions for FrodoKEM-1344
*           Instantiates "frodo_macrify.c" with the necessary matrix arithmetic functions
*********************************************************************************************/

#include "api_frodo1344.h"
#include "frodo_macrify.h"

#define CRYPTO_SECRETKEYBYTES FRODOKEM_SECRETKEYBYTES
#define CRYPTO_PUBLICKEYBYTES FRODOKEM_PUBLICKEYBYTES
#define CRYPTO_CIPHERTEXTBYTES FRODOKEM_CIPHERTEXTBYTES
#define CRYPTO_BYTES FRODOKEM_BYTES

// Parameters for "FrodoKEM-1344"
#define PARAMS_N 1344
#define PARAMS_NBAR 8
#define PARAMS_LOGQ 16
#define PARAMS_Q (1 << PARAMS_LOGQ)
#define PARAMS_EXTRACTED_BITS 4
#define PARAMS_STRIPE_STEP 8
#define PARAMS_PARALLEL 4
#define BYTES_SEED_A 16
#define BYTES_MU (PARAMS_EXTRACTED_BITS*PARAMS_NBAR*PARAMS_NBAR)/8
#define BYTES_SALT (2*CRYPTO_BYTES)
#define BYTES_SEED_SE (2*CRYPTO_BYTES)
#define BYTES_PKHASH CRYPTO_BYTES

#if (PARAMS_NBAR % 8 != 0)
#error You have modified the cryptographic parameters. FrodoKEM assumes PARAMS_NBAR is a multiple of 8.
#endif

// Selecting SHAKE XOF function for the KEM and noise sampling
#define shake     shake256

// CDF table
static const uint16_t CDF_TABLE[7] = {9142, 23462, 30338, 32361, 32725, 32765, 32767};
static const uint16_t CDF_TABLE_LEN = 7;

#define crypto_kem_keypair            ebp_frodo1344_keypair
#define crypto_kem_enc                ebp_frodo1344_encaps
#define crypto_kem_dec                ebp_frodo1344_decaps

#include "kem.c"
#include "noise.c"
#if defined(USE_REFERENCE)
#include "frodo_macrify_reference.c"
#else
#include "frodo_macrify.c"
#endif

_Static_assert(FRODOKEM_KEYGEN_RANDOMNESS == CRYPTO_BYTES + BYTES_SEED_SE + BYTES_SEED_A, "FrodoKEM keygen entropy size");
_Static_assert(FRODOKEM_ENCAP_RANDOMNESS == BYTES_MU + BYTES_SALT, "FrodoKEM encapsulation entropy size");

#if defined(__wasm__)
// The JavaScript caller owns these buffers and clears them after each call.
static uint8_t workspace[FRODOKEM_KEYGEN_RANDOMNESS + FRODOKEM_PUBLICKEYBYTES +
                         FRODOKEM_SECRETKEYBYTES + FRODOKEM_CIPHERTEXTBYTES + FRODOKEM_BYTES];

uint8_t *ebp_frodo1344_workspace(void) { return workspace; }
size_t ebp_frodo1344_stack_size(void) { return EBP_FRODOKEM_WASM_STACK_SIZE; }
#endif
