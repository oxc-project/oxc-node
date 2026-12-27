//! The part of Node-API that `create_resolve` and `load` use, for a process without Node.js.
//!
//! Both take JavaScript values, so a benchmark cannot call them in a plain executable: the linker
//! finds no Node-API there, and Node.js itself is no place to count instructions in, as its
//! threads and its garbage collector make every run different. The functions here keep the values
//! in Rust instead. They cost a little on their own, but the same in every run.
//!
//! The names at the end are only there for the linker, and panic. When an update of napi-rs calls
//! one of them, the panic names it: write it out here like the others.

use std::{
    cell::RefCell,
    ffi::{CStr, c_char, c_int, c_void},
    ptr,
    rc::Rc,
    slice,
};

use napi::{
    Env,
    bindgen_prelude::{FnArgs, FromNapiValue, Function},
    sys::{
        Status, TypedarrayType, ValueType, napi_env, napi_property_descriptor, napi_ref, napi_value,
    },
};

type Callback = Box<dyn Fn(napi_value) -> napi_value>;

/// What a `napi_value` points to.
pub enum Value {
    Undefined,
    Null,
    Boolean(bool),
    String(String),
    /// A `Buffer`.
    Bytes(Rc<[u8]>),
    Array(Vec<napi_value>),
    Object(Vec<(String, napi_value)>),
    /// Called with its first argument, or with a null pointer.
    Function(Callback),
}

thread_local! {
    /// Every value that [`scope`] has not freed yet. The boxes keep the addresses.
    #[expect(clippy::vec_box)]
    static VALUES: RefCell<Vec<Box<Value>>> = const { RefCell::new(Vec::new()) };
}

/// Runs one call from JavaScript, and frees the values that it created.
pub fn scope<T>(run: impl FnOnce() -> T) -> T {
    let start = VALUES.with_borrow(Vec::len);
    let result = run();
    // Moved out first: dropping a function's captures must not find `VALUES` borrowed.
    drop(VALUES.with_borrow_mut(|values| values.split_off(start)));
    result
}

pub fn value(value: Value) -> napi_value {
    VALUES.with_borrow_mut(|values| {
        values.push(Box::new(value));
        let value: *mut Value = &mut **values.last_mut().expect("just pushed");
        value.cast()
    })
}

pub fn string(text: &str) -> napi_value {
    value(Value::String(text.to_owned()))
}

pub fn object<const N: usize>(properties: [(&str, napi_value); N]) -> napi_value {
    value(Value::Object(
        properties.into_iter().map(|(name, value)| (name.to_owned(), value)).collect(),
    ))
}

/// The JavaScript environment: `process`, with no variable that oxc-node reads.
pub fn env() -> Env {
    let process = object([
        ("env", object([])),
        ("execArgv", value(Value::Array(Vec::new()))),
        ("getBuiltinModule", value(Value::Function(Box::new(builtin_module)))),
    ]);
    let global = object([("process", process)]);
    // Only the functions here read this pointer: see `napi_get_global`.
    Env::from_raw(global.cast())
}

/// `node:worker_threads` of the main thread, and `node:inspector` without a debugger.
fn builtin_module(_name: napi_value) -> napi_value {
    object([
        ("isMainThread", value(Value::Boolean(true))),
        ("url", value(Value::Function(Box::new(|_| value(Value::Undefined))))),
    ])
}

/// `callback` as the JavaScript function a hook is given to call the next one.
pub fn function<Args, Return>(
    env: &Env,
    callback: impl Fn(napi_value) -> napi_value + 'static,
) -> Function<'_, FnArgs<Args>, Return>
where
    FnArgs<Args>: napi::bindgen_prelude::JsValuesTupleIntoVec,
{
    let function = value(Value::Function(Box::new(callback)));
    // SAFETY: `function` is a function of `env`.
    unsafe { Function::from_napi_value(env.raw(), function) }
        .unwrap_or_else(|_| unreachable!("a function"))
}

/// The value `handle` points to.
///
/// # Safety
///
/// `handle` comes from [`value`], in a [`scope`] that still runs.
unsafe fn get<'a>(handle: napi_value) -> &'a mut Value {
    // SAFETY: the caller's. Nothing here holds on to the reference, so there is one at a time.
    unsafe { &mut *handle.cast::<Value>() }
}

/// Writes a function's result to where its caller wants it.
///
/// # Safety
///
/// `to` is null or can be written to.
unsafe fn put<T>(to: *mut T, value: T) -> c_int {
    if !to.is_null() {
        // SAFETY: the caller's.
        unsafe { to.write(value) };
    }
    Status::napi_ok
}

/// # Safety
///
/// `text` has `length` bytes, or ends with a zero byte when `length` is negative.
unsafe fn text<'a>(text: *const c_char, length: isize) -> &'a str {
    // SAFETY: the caller's.
    let bytes = match usize::try_from(length) {
        Ok(0) => &[],
        Ok(length) => unsafe { slice::from_raw_parts(text.cast(), length) },
        Err(_) => unsafe { CStr::from_ptr(text) }.to_bytes(),
    };
    str::from_utf8(bytes).expect("napi-rs passes UTF-8")
}

/// Sets a property of an object.
///
/// # Safety
///
/// As for [`get`].
unsafe fn set(handle: napi_value, name: &str, property: napi_value) -> c_int {
    // SAFETY: the caller's.
    let Value::Object(properties) = (unsafe { get(handle) }) else {
        return Status::napi_object_expected;
    };
    match properties.iter_mut().find(|(key, _)| key == name) {
        Some((_, value)) => *value = property,
        None => properties.push((name.to_owned(), property)),
    }
    Status::napi_ok
}

// Node-API's own signatures and names. napi-rs passes valid pointers, as it does to Node.js.
macro_rules! node_api {
    ($(fn $name:ident($($argument:ident: $type:ty),* $(,)?) $body:block)*) => {$(
        #[unsafe(no_mangle)]
        unsafe extern "C" fn $name(_: napi_env, $($argument: $type),*) -> c_int $body
    )*};
}

node_api! {
    fn napi_get_undefined(result: *mut napi_value) {
        unsafe { put(result, value(Value::Undefined)) }
    }

    fn napi_get_null(result: *mut napi_value) {
        unsafe { put(result, value(Value::Null)) }
    }

    fn napi_typeof(handle: napi_value, result: *mut c_int) {
        let kind = match unsafe { get(handle) } {
            Value::Undefined => ValueType::napi_undefined,
            Value::Null => ValueType::napi_null,
            Value::Boolean(_) => ValueType::napi_boolean,
            Value::String(_) => ValueType::napi_string,
            Value::Bytes(_) | Value::Array(_) | Value::Object(_) => ValueType::napi_object,
            Value::Function(_) => ValueType::napi_function,
        };
        unsafe { put(result, kind) }
    }

    fn napi_get_value_bool(handle: napi_value, result: *mut bool) {
        let Value::Boolean(boolean) = (unsafe { get(handle) }) else {
            return Status::napi_boolean_expected;
        };
        unsafe { put(result, *boolean) }
    }

    fn napi_create_string_utf8(from: *const c_char, length: isize, result: *mut napi_value) {
        unsafe { put(result, string(text(from, length))) }
    }

    // napi-rs passes ASCII here, which is UTF-8 too.
    fn napi_create_string_latin1(from: *const c_char, length: isize, result: *mut napi_value) {
        unsafe { put(result, string(text(from, length))) }
    }

    fn napi_get_value_string_utf8(
        handle: napi_value,
        buffer: *mut c_char,
        size: usize,
        result: *mut usize,
    ) {
        let Value::String(text) = (unsafe { get(handle) }) else {
            return Status::napi_string_expected;
        };
        if buffer.is_null() {
            return unsafe { put(result, text.len()) };
        }
        let length = text.len().min(size - 1);
        unsafe {
            ptr::copy_nonoverlapping(text.as_ptr().cast(), buffer, length);
            buffer.add(length).write(0);
            put(result, length)
        }
    }

    fn napi_create_object(result: *mut napi_value) {
        unsafe { put(result, object([])) }
    }

    fn napi_set_named_property(handle: napi_value, name: *const c_char, property: napi_value) {
        unsafe { set(handle, text(name, -1), property) }
    }

    fn napi_define_properties(
        handle: napi_value,
        count: usize,
        properties: *const napi_property_descriptor,
    ) {
        for property in unsafe { slice::from_raw_parts(properties, count) } {
            assert!(!property.utf8name.is_null() && !property.value.is_null(), "a plain property");
            unsafe { set(handle, text(property.utf8name, -1), property.value) };
        }
        Status::napi_ok
    }

    fn napi_get_named_property(
        handle: napi_value,
        name: *const c_char,
        result: *mut napi_value,
    ) {
        let name = unsafe { text(name, -1) };
        let property = match unsafe { get(handle) } {
            Value::Object(properties) => {
                properties.iter().find(|(key, _)| key == name).map(|(_, value)| *value)
            }
            _ => None,
        };
        unsafe { put(result, property.unwrap_or_else(|| value(Value::Undefined))) }
    }

    fn napi_create_array_with_length(length: usize, result: *mut napi_value) {
        unsafe { put(result, value(Value::Array(vec![ptr::null_mut(); length]))) }
    }

    fn napi_is_array(handle: napi_value, result: *mut bool) {
        unsafe { put(result, matches!(get(handle), Value::Array(_))) }
    }

    fn napi_get_array_length(handle: napi_value, result: *mut u32) {
        let Value::Array(elements) = (unsafe { get(handle) }) else {
            return Status::napi_array_expected;
        };
        unsafe { put(result, u32::try_from(elements.len()).expect("a short array")) }
    }

    fn napi_set_element(handle: napi_value, index: u32, element: napi_value) {
        let Value::Array(elements) = (unsafe { get(handle) }) else {
            return Status::napi_array_expected;
        };
        elements[index as usize] = element;
        Status::napi_ok
    }

    fn napi_get_element(handle: napi_value, index: u32, result: *mut napi_value) {
        let Value::Array(elements) = (unsafe { get(handle) }) else {
            return Status::napi_array_expected;
        };
        unsafe { put(result, elements[index as usize]) }
    }

    fn napi_call_function(
        _this: napi_value,
        function: napi_value,
        count: usize,
        arguments: *const napi_value,
        result: *mut napi_value,
    ) {
        let Value::Function(callback) = (unsafe { get(function) }) else {
            return Status::napi_function_expected;
        };
        let argument = if count > 0 { unsafe { *arguments } } else { ptr::null_mut() };
        unsafe { put(result, callback(argument)) }
    }

    fn napi_is_promise(_handle: napi_value, result: *mut bool) {
        unsafe { put(result, false) }
    }

    fn napi_is_exception_pending(result: *mut bool) {
        unsafe { put(result, false) }
    }

    fn napi_is_typedarray(handle: napi_value, result: *mut bool) {
        unsafe { put(result, matches!(get(handle), Value::Bytes(_))) }
    }

    fn napi_is_buffer(handle: napi_value, result: *mut bool) {
        unsafe { put(result, matches!(get(handle), Value::Bytes(_))) }
    }

    fn napi_get_typedarray_info(
        handle: napi_value,
        kind: *mut c_int,
        length: *mut usize,
        data: *mut *mut c_void,
        buffer: *mut napi_value,
        offset: *mut usize,
    ) {
        let Value::Bytes(bytes) = (unsafe { get(handle) }) else {
            return Status::napi_invalid_arg;
        };
        unsafe {
            put(kind, TypedarrayType::uint8_array);
            put(length, bytes.len());
            // Only ever read: the benchmarks hand out what they read from disk.
            put(data, bytes.as_ptr().cast_mut().cast());
            put(buffer, handle);
            put(offset, 0)
        }
    }

    // A reference is the value itself: nothing here uses one after its `scope`.
    fn napi_create_reference(handle: napi_value, _count: u32, result: *mut napi_ref) {
        unsafe { put(result, handle.cast()) }
    }

    fn napi_get_reference_value(reference: napi_ref, result: *mut napi_value) {
        unsafe { put(result, reference.cast()) }
    }

    fn napi_reference_unref(_reference: napi_ref, result: *mut u32) {
        unsafe { put(result, 0) }
    }

    fn napi_delete_reference(_reference: napi_ref) {
        Status::napi_ok
    }
}

/// [`env`] is a pointer to the global object.
#[unsafe(no_mangle)]
unsafe extern "C" fn napi_get_global(env: napi_env, result: *mut napi_value) -> c_int {
    unsafe { put(result, env.cast()) }
}

macro_rules! not_needed {
    ($($name:ident)*) => {$(
        #[unsafe(no_mangle)]
        extern "C" fn $name() -> c_int {
            panic!(concat!(stringify!($name), " is not written out in benches/loader/node_api.rs"))
        }
    )*};
}

// The rest of Node-API version 3, the one that this crate builds napi-rs for.
not_needed! {
    napi_get_last_error_info
    napi_get_boolean
    napi_create_array
    napi_create_double
    napi_create_int32
    napi_create_uint32
    napi_create_int64
    napi_create_string_utf16
    napi_create_symbol
    napi_create_function
    napi_create_error
    napi_create_type_error
    napi_create_range_error
    napi_get_value_double
    napi_get_value_int32
    napi_get_value_uint32
    napi_get_value_int64
    napi_get_value_string_latin1
    napi_get_value_string_utf16
    napi_coerce_to_bool
    napi_coerce_to_number
    napi_coerce_to_object
    napi_coerce_to_string
    napi_get_prototype
    napi_get_property_names
    napi_set_property
    napi_has_property
    napi_get_property
    napi_delete_property
    napi_has_own_property
    napi_has_named_property
    napi_has_element
    napi_delete_element
    napi_strict_equals
    napi_new_instance
    napi_instanceof
    napi_get_cb_info
    napi_get_new_target
    napi_define_class
    napi_wrap
    napi_unwrap
    napi_remove_wrap
    napi_create_external
    napi_get_value_external
    napi_reference_ref
    napi_open_handle_scope
    napi_close_handle_scope
    napi_open_escapable_handle_scope
    napi_close_escapable_handle_scope
    napi_escape_handle
    napi_throw
    napi_throw_error
    napi_throw_type_error
    napi_throw_range_error
    napi_is_error
    napi_get_and_clear_last_exception
    napi_is_arraybuffer
    napi_create_arraybuffer
    napi_create_external_arraybuffer
    napi_get_arraybuffer_info
    napi_create_typedarray
    napi_create_dataview
    napi_is_dataview
    napi_get_dataview_info
    napi_get_version
    napi_create_promise
    napi_resolve_deferred
    napi_reject_deferred
    napi_run_script
    napi_adjust_external_memory
    napi_module_register
    napi_fatal_error
    napi_async_init
    napi_async_destroy
    napi_make_callback
    napi_create_buffer
    napi_create_external_buffer
    napi_create_buffer_copy
    napi_get_buffer_info
    napi_create_async_work
    napi_delete_async_work
    napi_queue_async_work
    napi_cancel_async_work
    napi_get_node_version
    napi_get_uv_event_loop
    uv_run
    napi_fatal_exception
    napi_add_env_cleanup_hook
    napi_remove_env_cleanup_hook
    napi_open_callback_scope
    napi_close_callback_scope
}
