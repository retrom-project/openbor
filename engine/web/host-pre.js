Module['retromFrames'] = 0;
Module['retromPaused'] = false;
Module['retromStopped'] = false;
Module['retromAbi'] = 'openbor-host-v1';
Module['retromKeys'] = [];
if (Module['canvas']) {
    const canvas = Module['canvas'];
    const getContext = canvas.getContext;
    canvas.getContext = function(kind, attributes) {
        return getContext.call(this, kind, kind === 'webgl' || kind === 'webgl2'
            ? {...attributes, preserveDrawingBuffer: true} : attributes);
    };
}
Module['retromSetPaused'] = async function(paused) {
    Module['retromPaused'] = paused;
    const context = Module['SDL2']?.audioContext;
    if (context && context.state !== 'closed') {
        if (paused) await context.suspend();
        else void context.resume().catch(() => {});
    }
};
Module['retromStop'] = function() {
    Module['retromStopped'] = true;
    Module['retromPaused'] = false;
    Module['retromKeys'] = [];
    Module['retromWake']?.();
};
Module['retromDispose'] = async function() {
    const context = Module['SDL2']?.audioContext;
    if (context && context.state !== 'closed') await context.close();
};
Module['retromNextFrame'] = function() {
    return new Promise(resolve => {
        let frame;
        const finish = () => {
            clearTimeout(timer);
            if (frame !== undefined) cancelAnimationFrame(frame);
            Module['retromWake'] = undefined;
            resolve();
        };
        const timer = setTimeout(finish, 100);
        frame = requestAnimationFrame(finish);
        Module['retromWake'] = finish;
    });
};
Module['retromContentIOAsyncify'] = function() {
    return typeof Asyncify !== 'undefined' ? Asyncify : undefined;
};
Module['retromWhenAsyncifyDone'] = function() {
    return typeof Asyncify !== 'undefined' && Asyncify.currData
        ? Asyncify.whenDone()
        : Promise.resolve();
};
const installRetromReadv = function() {
    if (typeof doReadv !== 'function' || typeof Asyncify === 'undefined') return;
    let retromReadvState = null;
    doReadv = function(stream, iov, iovcnt, offset) {
        let ret = 0;
        let i = 0;
        if (Asyncify.state === Asyncify.State.Rewinding && retromReadvState) {
            i = retromReadvState.i;
            ret = retromReadvState.ret;
            iov += i * 8;
            if (typeof offset !== 'undefined') offset += ret;
            retromReadvState = null;
        } else {
            retromReadvState = null;
        }
        for (; i < iovcnt; i++) {
            if (typeof wasmMemory !== 'undefined' && wasmMemory && HEAP8 && HEAP8.buffer !== wasmMemory.buffer && typeof updateMemoryViews === 'function') {
                updateMemoryViews();
            }
            const ptr = HEAPU32[iov >> 2];
            const len = HEAPU32[(iov + 4) >> 2];
            iov += 8;
            const pos = stream.position;
            const curr = FS.read(stream, HEAP8, ptr, len, offset);
            if (Asyncify.state === Asyncify.State.Unwinding) {
                if (typeof offset === 'undefined') stream.position = pos;
                retromReadvState = {i, ret};
                return 0;
            }
            if (curr < 0) {
                if (typeof offset === 'undefined') stream.position = pos;
                return -1;
            }
            ret += curr;
            if (curr < len) break;
            if (typeof offset !== 'undefined') offset += curr;
        }
        return ret;
    };
};
if (typeof Module['preInit'] === 'function') {
    Module['preInit'] = [installRetromReadv, Module['preInit']];
} else if (Array.isArray(Module['preInit'])) {
    Module['preInit'] = [installRetromReadv, ...Module['preInit']];
} else {
    Module['preInit'] = [installRetromReadv];
}
