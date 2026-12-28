//! One V8 isolate on its own thread. The thread owns all JavaScript state; the
//! rest of the app talks to it through [`ScriptHost::call`].
use std::collections::HashMap;
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex, Once};
use std::time::{Duration, Instant};

use futures_util::future::BoxFuture;
use serde_json::Value;
use tokio::sync::{oneshot, watch};
use tokio::task::JoinSet;

use crate::error::{AppError, Category, Result};

const BUNDLE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/gen/script-host/script-host.js"));
const HEAP_LIMIT_BYTES: usize = 2 << 30;
/// Room for V8 to unwind after a script exhausts the heap.
const HEAP_GRACE_BYTES: usize = 256 << 20;
const THREAD_STACK_BYTES: usize = 8 << 20;

/// BSON payload in, BSON reply (or a JSON error object) out.
pub type OpResult = std::result::Result<Vec<u8>, String>;
type RunOp = Box<dyn Fn(String, Vec<u8>) -> BoxFuture<'static, OpResult> + Send>;

pub struct HostConfig {
    pub run_op: RunOp,
    /// Receives each engine event envelope as JSON.
    pub emit: Box<dyn Fn(Value) + Send>,
}

enum Message {
    Call { id: u64, method: &'static str, args: String },
    OpDone { id: u32, result: OpResult },
    Timer(u32),
    Stop,
}

type Replies = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value>>>>>;

pub struct ScriptHost {
    messages: Sender<Message>,
    replies: Replies,
    next_call: AtomicU64,
    isolate: v8::IsolateHandle,
    status: Arc<Status>,
    ended: watch::Receiver<()>,
}

#[derive(Default)]
struct Status {
    stopped: AtomicBool,
    out_of_memory: AtomicBool,
}

impl Status {
    fn stopped(&self) -> bool {
        self.stopped.load(Ordering::SeqCst)
    }

    fn error(&self) -> AppError {
        if self.out_of_memory.load(Ordering::SeqCst) {
            return AppError::new(Category::UtilityProcessCrash, "The script used too much memory and was stopped.")
                .with_hint("Read the data in smaller parts, for example with a cursor.");
        }
        AppError::new(Category::UtilityProcessCrash, "The script engine was stopped.")
    }
}

impl ScriptHost {
    /// Start the isolate thread. Must run inside a tokio runtime, which also
    /// executes the driver operations scripts start.
    pub async fn start(config: HostConfig) -> Result<Arc<Self>> {
        let (messages, inbox) = channel();
        let (ready, started) = oneshot::channel();
        let replies = Replies::default();
        let status = Arc::new(Status::default());
        let state = HostState {
            config,
            messages: messages.clone(),
            replies: replies.clone(),
            tasks: JoinSet::new(),
            runtime: tokio::runtime::Handle::current(),
            started: Instant::now(),
        };
        let thread_status = status.clone();
        let (alive, ended) = watch::channel(());
        std::thread::Builder::new()
            .name("mongog-script".into())
            .stack_size(THREAD_STACK_BYTES)
            .spawn(move || {
                let _alive = alive;
                run_isolate(state, inbox, thread_status, ready);
            })
            .map_err(|error| crash(format!("The script engine could not start: {error}")))?;
        let isolate = started.await.map_err(|_| crash("The script engine could not start."))?;
        Ok(Arc::new(Self { messages, replies, next_call: AtomicU64::new(1), isolate, status, ended }))
    }

    /// Call a method of `js/entry.ts` and wait for its JSON result.
    pub async fn call(&self, method: &'static str, args: Value) -> Result<Value> {
        let id = self.next_call.fetch_add(1, Ordering::Relaxed);
        let (reply, result) = oneshot::channel();
        self.replies.lock().unwrap().insert(id, reply);
        // The thread drops its receiver before it drains `replies`, so a call is
        // either answered by the drain or rejected here.
        if self.messages.send(Message::Call { id, method, args: args.to_string() }).is_err() {
            self.replies.lock().unwrap().remove(&id);
        }
        result.await.unwrap_or_else(|_| Err(self.status.error()))
    }

    pub fn is_alive(&self) -> bool {
        !self.status.stopped()
    }

    /// Wait until the engine has stopped and return the reason.
    pub fn stopped(&self) -> impl Future<Output = AppError> + Send + use<> {
        let (mut ended, status) = (self.ended.clone(), self.status.clone());
        async move {
            while ended.changed().await.is_ok() {}
            status.error()
        }
    }

    /// Stop everything at once, including a script stuck in a loop.
    pub fn terminate(&self) {
        self.status.stopped.store(true, Ordering::SeqCst);
        self.isolate.terminate_execution();
        let _ = self.messages.send(Message::Stop);
    }
}

impl Drop for ScriptHost {
    fn drop(&mut self) {
        self.terminate();
    }
}

fn crash(message: impl Into<String>) -> AppError {
    AppError::new(Category::UtilityProcessCrash, message)
}

/// Owned by the isolate thread, reachable from callbacks as an isolate slot.
struct HostState {
    config: HostConfig,
    messages: Sender<Message>,
    replies: Replies,
    /// Dropped with the thread, which aborts every operation in flight.
    tasks: JoinSet<()>,
    runtime: tokio::runtime::Handle,
    started: Instant,
}

struct HeapGuard {
    status: Arc<Status>,
    isolate: v8::IsolateHandle,
}

unsafe extern "C" fn near_heap_limit(data: *mut c_void, current: usize, _initial: usize) -> usize {
    let guard = unsafe { &*(data as *const HeapGuard) };
    guard.status.out_of_memory.store(true, Ordering::SeqCst);
    guard.status.stopped.store(true, Ordering::SeqCst);
    guard.isolate.terminate_execution();
    current + HEAP_GRACE_BYTES
}

fn initialize_v8() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        v8::V8::initialize_platform(v8::new_default_platform(0, false).make_shared());
        v8::V8::initialize();
    });
}

fn run_isolate(
    state: HostState,
    inbox: Receiver<Message>,
    status: Arc<Status>,
    ready: oneshot::Sender<v8::IsolateHandle>,
) {
    initialize_v8();
    let replies = state.replies.clone();
    let mut isolate = v8::Isolate::new(v8::CreateParams::default().heap_limits(0, HEAP_LIMIT_BYTES));
    isolate.set_microtasks_policy(v8::MicrotasksPolicy::Explicit);
    isolate.set_slot(state);
    let guard = Box::new(HeapGuard { status: status.clone(), isolate: isolate.thread_safe_handle() });
    isolate.add_near_heap_limit_callback(near_heap_limit, &*guard as *const HeapGuard as *mut c_void);
    if ready.send(isolate.thread_safe_handle()).is_ok() {
        serve(&mut isolate, &inbox, &status);
    }
    status.stopped.store(true, Ordering::SeqCst);
    drop(inbox);
    replies.lock().unwrap().drain().for_each(|(_, reply)| drop(reply.send(Err(status.error()))));
    isolate.remove_slot::<HostState>();
    drop(isolate);
    drop(guard);
}

fn serve(isolate: &mut v8::OwnedIsolate, inbox: &Receiver<Message>, status: &Status) {
    v8::scope!(let handles, isolate);
    let context = v8::Context::new(handles, Default::default());
    let scope = &mut v8::ContextScope::new(handles, context);
    install_native(scope, context);

    let source = v8::String::new(scope, BUNDLE).expect("bundle fits in a V8 string");
    let started = v8::Script::compile(scope, source, None).and_then(|script| script.run(scope));
    assert!(started.is_some() || status.stopped(), "script host bundle failed to load");
    if status.stopped() {
        return;
    }
    let host = object_property(scope, context.global(scope), "__host");
    let [call, finish, timer] =
        ["call", "finishOperation", "fireTimer"].map(|name| function_property(scope, host, name));

    while let Ok(message) = inbox.recv() {
        {
            v8::scope!(let scope, scope);
            let (function, args) = match message {
                Message::Stop => return,
                Message::Call { id, method, args } => {
                    (call, vec![number(scope, id as f64), string(scope, method), string(scope, &args)])
                }
                Message::Timer(id) => (timer, vec![number(scope, id.into())]),
                Message::OpDone { id, result } => {
                    let (bytes, error) = match result {
                        Ok(bytes) => (uint8_array(scope, bytes).into(), v8::undefined(scope).into()),
                        Err(error) => (v8::undefined(scope).into(), string(scope, &error)),
                    };
                    (finish, vec![number(scope, id.into()), bytes, error])
                }
            };
            // JavaScript handles its own errors; an exception here can only be a
            // throwing timer callback, which must not end the host.
            v8::tc_scope!(let scope, scope);
            function.call(scope, host.into(), &args);
        }
        scope.perform_microtask_checkpoint();
        if status.stopped() {
            return;
        }
    }
}

type Scope<'s, 'i> = v8::PinScope<'s, 'i>;
type Args<'s> = v8::FunctionCallbackArguments<'s>;
type Return<'s> = v8::ReturnValue<'s>;

fn install_native(scope: &mut Scope, context: v8::Local<v8::Context>) {
    let native = v8::Object::new(scope);
    let functions: [(&str, v8::Local<v8::Function>); 10] = [
        ("op", v8::Function::new(scope, native_op).unwrap()),
        ("timer", v8::Function::new(scope, native_timer).unwrap()),
        ("emit", v8::Function::new(scope, native_emit).unwrap()),
        ("reply", v8::Function::new(scope, native_reply).unwrap()),
        ("now", v8::Function::new(scope, native_now).unwrap()),
        ("randomBytes", v8::Function::new(scope, native_random_bytes).unwrap()),
        ("utf8Encode", v8::Function::new(scope, native_utf8_encode).unwrap()),
        ("utf8Decode", v8::Function::new(scope, native_utf8_decode).unwrap()),
        ("createContext", v8::Function::new(scope, native_create_context).unwrap()),
        ("runInContext", v8::Function::new(scope, native_run_in_context).unwrap()),
    ];
    for (name, function) in functions {
        let key = string(scope, name);
        native.set(scope, key, function.into());
    }
    let key = string(scope, "__native");
    context.global(scope).set(scope, key, native.into());
}

fn string<'s>(scope: &Scope<'s, '_>, text: &str) -> v8::Local<'s, v8::Value> {
    v8::String::new(scope, text).unwrap_or_else(|| v8::String::empty(scope)).into()
}

fn number<'s>(scope: &Scope<'s, '_>, value: f64) -> v8::Local<'s, v8::Value> {
    v8::Number::new(scope, value).into()
}

fn uint8_array<'s>(scope: &Scope<'s, '_>, bytes: Vec<u8>) -> v8::Local<'s, v8::Uint8Array> {
    let length = bytes.len();
    let store = v8::ArrayBuffer::new_backing_store_from_vec(bytes).make_shared();
    let buffer = v8::ArrayBuffer::with_backing_store(scope, &store);
    v8::Uint8Array::new(scope, buffer, 0, length).unwrap()
}

fn copy_bytes(value: v8::Local<v8::Value>) -> Vec<u8> {
    let Ok(view) = v8::Local::<v8::ArrayBufferView>::try_from(value) else { return Vec::new() };
    let mut bytes = vec![0; view.byte_length()];
    view.copy_contents(&mut bytes);
    bytes
}

fn object_property<'s>(scope: &Scope<'s, '_>, target: v8::Local<v8::Object>, name: &str) -> v8::Local<'s, v8::Object> {
    let key = string(scope, name);
    target.get(scope, key).unwrap().try_into().unwrap()
}

fn function_property<'s>(
    scope: &Scope<'s, '_>,
    target: v8::Local<v8::Object>,
    name: &str,
) -> v8::Local<'s, v8::Function> {
    let key = string(scope, name);
    target.get(scope, key).unwrap().try_into().unwrap()
}

/// Run `work` on tokio and post its message back to the isolate thread.
fn spawn(state: &mut HostState, work: impl Future<Output = Message> + Send + 'static) {
    while state.tasks.try_join_next().is_some() {}
    let messages = state.messages.clone();
    state.tasks.spawn_on(
        async move {
            let _ = messages.send(work.await);
        },
        &state.runtime,
    );
}

fn native_op(scope: &mut Scope, args: Args, _: Return) {
    let id = args.get(0).uint32_value(scope).unwrap_or(0);
    let name = args.get(1).to_rust_string_lossy(scope);
    let payload = copy_bytes(args.get(2));
    let state = scope.get_slot_mut::<HostState>().unwrap();
    let operation = (state.config.run_op)(name, payload);
    spawn(state, async move { Message::OpDone { id, result: operation.await } });
}

fn native_timer(scope: &mut Scope, args: Args, _: Return) {
    let id = args.get(0).uint32_value(scope).unwrap_or(0);
    let delay = Duration::from_secs_f64(args.get(1).number_value(scope).unwrap_or(0.0).max(0.0) / 1000.0);
    let state = scope.get_slot_mut::<HostState>().unwrap();
    spawn(state, async move {
        tokio::time::sleep(delay).await;
        Message::Timer(id)
    });
}

fn parse_json(text: &str) -> Value {
    serde_json::from_str(text).unwrap_or(Value::Null)
}

fn native_emit(scope: &mut Scope, args: Args, _: Return) {
    let event = parse_json(&args.get(0).to_rust_string_lossy(scope));
    (scope.get_slot::<HostState>().unwrap().config.emit)(event);
}

fn native_reply(scope: &mut Scope, args: Args, _: Return) {
    let id = args.get(0).number_value(scope).unwrap_or(0.0) as u64;
    let succeeded = args.get(1).is_true();
    let value = parse_json(&args.get(2).to_rust_string_lossy(scope));
    let result = if succeeded {
        Ok(value)
    } else {
        Err(serde_json::from_value(value).unwrap_or_else(|_| crash("The script engine returned an invalid error.")))
    };
    let reply = scope.get_slot::<HostState>().unwrap().replies.lock().unwrap().remove(&id);
    if let Some(reply) = reply {
        let _ = reply.send(result);
    }
}

fn native_now(scope: &mut Scope, _: Args, mut rv: Return) {
    rv.set_double(scope.get_slot::<HostState>().unwrap().started.elapsed().as_secs_f64() * 1000.0);
}

fn native_random_bytes(scope: &mut Scope, args: Args, mut rv: Return) {
    let mut bytes = vec![0; args.get(0).uint32_value(scope).unwrap_or(0) as usize];
    getrandom::fill(&mut bytes).expect("operating system randomness is available");
    rv.set(uint8_array(scope, bytes).into());
}

fn native_utf8_encode(scope: &mut Scope, args: Args, mut rv: Return) {
    let text = args.get(0).to_rust_string_lossy(scope);
    rv.set(uint8_array(scope, text.into_bytes()).into());
}

fn native_utf8_decode(scope: &mut Scope, args: Args, mut rv: Return) {
    let bytes = copy_bytes(args.get(0));
    let fatal = args.get(1).is_true();
    let text = match std::str::from_utf8(&bytes) {
        Ok(text) => text.into(),
        Err(_) if fatal => return throw_type_error(scope, "The encoded data was not valid for encoding utf-8"),
        Err(_) => String::from_utf8_lossy(&bytes),
    };
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    rv.set(string(scope, text));
}

fn throw_type_error(scope: &Scope, message: &str) {
    let message = v8::String::new(scope, message).unwrap();
    let error = v8::Exception::type_error(scope, message);
    scope.throw_exception(error);
}

/// A fresh realm for user code: no `eval`/`Function`, no WebAssembly.
fn native_create_context(scope: &mut Scope, _: Args, mut rv: Return) {
    let context = v8::Context::new(scope, Default::default());
    // The engine reads results across realms, as `node:vm` allows.
    let token = scope.get_current_context().get_security_token(scope);
    context.set_security_token(token);
    context.set_allow_generation_from_strings(false);
    let global = context.global(scope);
    let scope = &v8::ContextScope::new(scope, context);
    let key = string(scope, "WebAssembly");
    global.delete(scope, key);
    rv.set(global.into());
}

fn native_run_in_context(scope: &mut Scope, args: Args, mut rv: Return) {
    let context =
        v8::Local::<v8::Object>::try_from(args.get(0)).ok().and_then(|global| global.get_creation_context(scope));
    let Some(context) = context else { return throw_type_error(scope, "Unknown script context") };
    let scope = &v8::ContextScope::new(scope, context);
    let (Some(code), name) = (args.get(1).to_string(scope), args.get(2)) else { return };
    let origin = v8::ScriptOrigin::new(scope, name, 0, 0, false, 0, None, false, false, false, None);
    // A pending exception propagates to the JavaScript caller.
    if let Some(value) = v8::Script::compile(scope, code, Some(&origin)).and_then(|script| script.run(scope)) {
        rv.set(value);
    }
}
