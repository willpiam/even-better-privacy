cmake_minimum_required(VERSION 3.18.1)
project(ebp_pq C)

set(CMAKE_C_STANDARD 11)
set(CMAKE_C_STANDARD_REQUIRED ON)

get_filename_component(EBP_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/../../.." ABSOLUTE)
set(FRODO_DIR "${EBP_ROOT}/c-core/vendor/frodokem")
set(HQC_DIR "${EBP_ROOT}/c-core/vendor/hqc")

add_library(
  ebp_pq SHARED
  src/main/cpp/ebp_pq_jni.c
  "${FRODO_DIR}/frodo1344.c"
  "${FRODO_DIR}/util.c"
  "${HQC_DIR}/fips202.c"
)

target_include_directories(
  ebp_pq PRIVATE
  "${FRODO_DIR}"
  "${HQC_DIR}"
)

target_compile_options(
  ebp_pq PRIVATE
  -O2
  -DNDEBUG
  -fvisibility=hidden
)

find_package(openssl REQUIRED CONFIG)
find_library(LOG_LIB log)

target_link_libraries(
  ebp_pq
  openssl::crypto
  ${LOG_LIB}
)
