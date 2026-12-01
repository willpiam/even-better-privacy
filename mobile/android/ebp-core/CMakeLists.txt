cmake_minimum_required(VERSION 3.18.1)
project(ebp_core C)

set(CMAKE_C_STANDARD 11)
set(CMAKE_C_STANDARD_REQUIRED ON)

get_filename_component(EBP_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/../../.." ABSOLUTE)
set(CORE_DIR "${EBP_ROOT}/c-core")

# Same source set as c-core/Makefile, plus vendored utf8proc (desktop links -lutf8proc).
file(GLOB CORE_SOURCES "${CORE_DIR}/src/*.c")
file(GLOB JANSSON_SOURCES "${CORE_DIR}/vendor/jansson/src/*.c")
file(GLOB HQC_SOURCES "${CORE_DIR}/vendor/hqc/*.c")

add_library(
  ebp_core SHARED
  src/main/cpp/ebp_core_jni.c
  ${CORE_SOURCES}
  ${JANSSON_SOURCES}
  ${HQC_SOURCES}
  "${CORE_DIR}/vendor/ryu/ryu/d2s.c"
  "${CORE_DIR}/vendor/frodokem/frodo1344.c"
  "${CORE_DIR}/vendor/frodokem/util.c"
  "${CORE_DIR}/vendor/utf8proc/utf8proc.c"
)

# compat/ must come first: vendored HQC headers include <immintrin.h>, which is x86-only.
target_include_directories(
  ebp_core PRIVATE
  src/main/cpp/compat
  "${CORE_DIR}/include"
  "${CORE_DIR}/src"
  "${CORE_DIR}/vendor/ryu"
  "${CORE_DIR}/vendor/jansson/src"
  "${CORE_DIR}/vendor/hqc"
  "${CORE_DIR}/vendor/frodokem"
  "${CORE_DIR}/vendor/utf8proc"
)

target_compile_definitions(
  ebp_core PRIVATE
  HAVE_CONFIG_H
  EBP_OPENSSL_ARGON2
  UTF8PROC_STATIC
  NDEBUG
)

target_compile_options(
  ebp_core PRIVATE
  -O2
  -fvisibility=hidden
)

find_package(openssl REQUIRED CONFIG)
find_library(LOG_LIB log)

target_link_libraries(
  ebp_core
  openssl::crypto
  ${LOG_LIB}
  m
)
