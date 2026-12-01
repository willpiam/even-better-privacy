/********************************************************************************************
* FrodoKEM: Learning with Errors Key Encapsulation
*
* Abstract: parameters and API for FrodoKEM-1344
*********************************************************************************************/

#ifndef _API_Frodo1344_H_
#define _API_Frodo1344_H_


#define FRODOKEM_KEYGEN_RANDOMNESS 112
#define FRODOKEM_ENCAP_RANDOMNESS 96

#define FRODOKEM_SECRETKEYBYTES  43088
#define FRODOKEM_PUBLICKEYBYTES  21520
#define FRODOKEM_BYTES              32
#define FRODOKEM_CIPHERTEXTBYTES 21696


int ebp_frodo1344_keypair(unsigned char *pk, unsigned char *sk, const unsigned char *randomness);
int ebp_frodo1344_encaps(unsigned char *ct, unsigned char *ss, const unsigned char *pk, const unsigned char *randomness);
int ebp_frodo1344_decaps(unsigned char *ss, const unsigned char *ct, const unsigned char *sk);


#endif
