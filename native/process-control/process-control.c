// What macOS does with a process when memory runs out, and whether it did it (libproc.h).
// Node-API is a stable C ABI, so the few functions used are declared here and the build needs
// neither Node.js's headers nor a rebuild for another Electron. The process that loads this
// provides them.

#include <errno.h>
#include <libproc.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <sys/proc_info.h>
#include <unistd.h>

typedef struct napi_env__ *napi_env;
typedef struct napi_value__ *napi_value;
typedef struct napi_callback_info__ *napi_callback_info;
typedef napi_value (*napi_callback)(napi_env env, napi_callback_info info);
typedef int napi_status; // An enum in C, 0 for napi_ok.

#define NAPI_EXPORT __attribute__((visibility("default")))
#define NAPI_AUTO_LENGTH SIZE_MAX

extern napi_status napi_create_function(napi_env env, const char *name, size_t length,
                                        napi_callback callback, void *data, napi_value *result);
extern napi_status napi_set_named_property(napi_env env, napi_value object, const char *name,
                                           napi_value value);
extern napi_status napi_get_cb_info(napi_env env, napi_callback_info info, size_t *argc,
                                    napi_value *argv, napi_value *this_arg, void **data);
extern napi_status napi_get_value_int32(napi_env env, napi_value value, int32_t *result);
extern napi_status napi_create_uint32(napi_env env, uint32_t value, napi_value *result);
extern napi_status napi_get_null(napi_env env, napi_value *result);

// setNoControl(): takes back what macOS would do with this process; 0, or the errno.
static napi_value set_no_control(napi_env env, napi_callback_info info) {
  (void)info;
  errno = 0;
  int failed = proc_setpcontrol(PROC_SETPC_NONE);
  napi_value result = NULL;
  napi_create_uint32(env, failed == 0 ? 0 : (uint32_t)(errno != 0 ? errno : failed), &result);
  return result;
}

// flags(pid): the process's pbi_flags, or null when they cannot be read.
static napi_value flags(napi_env env, napi_callback_info info) {
  size_t count = 1;
  napi_value argument = NULL;
  napi_value result = NULL;
  int32_t pid = 0;
  struct proc_bsdinfo process;
  bool read = napi_get_cb_info(env, info, &count, &argument, NULL, NULL) == 0 && count == 1 &&
              napi_get_value_int32(env, argument, &pid) == 0 && pid > 0 &&
              proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &process, sizeof(process)) ==
                  (int)sizeof(process);
  if (read) napi_create_uint32(env, process.pbi_flags, &result);
  else napi_get_null(env, &result);
  return result;
}

static void export_function(napi_env env, napi_value exports, const char *name,
                            napi_callback callback) {
  napi_value function = NULL;
  if (napi_create_function(env, name, NAPI_AUTO_LENGTH, callback, NULL, &function) == 0) {
    napi_set_named_property(env, exports, name, function);
  }
}

NAPI_EXPORT int32_t node_api_module_get_api_version_v1(void) { return 8; }

NAPI_EXPORT napi_value napi_register_module_v1(napi_env env, napi_value exports) {
  export_function(env, exports, "setNoControl", set_no_control);
  export_function(env, exports, "flags", flags);
  return exports;
}
