<template>
  <div class="bg-white p-6 rounded shadow border-l-4" :class="isRecording ? 'border-red-500' : 'border-brand-primary'">
    <h2 class="text-xl font-bold mb-2 text-text-main">Live Microphone Transcription</h2>
    <p class="text-sm text-gray-500 mb-4">Record your voice to generate text in real-time (Spanish &amp; English).</p>

    <!-- Microphone selector -->
    <div v-if="audioDevices.length > 0" class="mb-3">
      <label class="block text-xs font-semibold text-gray-600 mb-1">Microphone</label>
      <select
        v-model="selectedDeviceId"
        :disabled="isRecording || loading"
        class="w-full text-xs border border-gray-300 rounded px-2.5 py-1.5 text-gray-700 bg-white disabled:opacity-60"
      >
        <option value="">System Default Microphone</option>
        <option v-for="device in audioDevices" :key="device.deviceId" :value="device.deviceId">
          {{ device.label || `Microphone (${device.deviceId.slice(0, 8)})` }}
        </option>
      </select>
    </div>

    <div class="mb-4">
      <button v-if="!isRecording" @click="startRecording" :disabled="loading" class="w-full bg-brand-primary hover:bg-brand-secondary text-white font-bold py-2 px-4 rounded transition-colors disabled:opacity-50">
        {{ loading ? 'Connecting...' : 'Start Recording' }}
      </button>
      <button v-else @click="stopRecording" class="w-full bg-red-600 hover:bg-red-700 text-white font-bold py-2 px-4 rounded transition-colors drop-shadow-md animate-pulse">
        Stop Recording
      </button>
    </div>

    <div v-if="isRecording" class="mb-3 space-y-1">
      <div class="flex items-center space-x-2 text-xs text-gray-600">
        <span class="inline-block w-2 h-2 rounded-full bg-red-500 animate-ping"></span>
        <span>Listening...</span>
        <div class="flex-1 h-2 bg-gray-200 rounded overflow-hidden">
          <div class="h-full bg-brand-primary transition-all duration-75" :style="{ width: `${Math.min(100, micLevel)}%` }"></div>
        </div>
      </div>
      <p v-if="activeDeviceLabel" class="text-[11px] text-gray-400 truncate">Input: {{ activeDeviceLabel }}</p>
    </div>

    <div class="bg-surface-tint p-4 rounded min-h-[100px] border border-gray-200">
      <p v-if="!transcriptionText && !currentPartial && !isRecording" class="text-text-muted italic text-sm text-center mt-6">Transcription will appear here...</p>
      <p v-else-if="!transcriptionText && !currentPartial && isRecording" class="text-text-muted italic text-sm text-center mt-6">Speak into your microphone...</p>
      <p v-else class="text-text-body">
        {{ transcriptionText }}<span class="text-text-muted">{{ currentPartial }}</span>
      </p>
    </div>

    <p v-if="errorMessage" class="text-red-600 text-xs mt-3">{{ errorMessage }}</p>

    <button v-if="(transcriptionText || currentPartial) && !isRecording && !saved" @click="saveTranscription" class="mt-4 w-full bg-brand-success hover:opacity-90 text-white font-bold py-2 px-4 rounded transition-colors">
      Save Transcription
    </button>
    <p v-if="saved" class="text-brand-success text-sm mt-4 text-center flex justify-center items-center">
      <svg class="w-4 h-4 mr-1" fill="currentColor" viewBox="0 0 20 20"><path fill-rule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clip-rule="evenodd"></path></svg>
      Saved successfully!
    </p>
  </div>
</template>

<script setup>
import { ref, onMounted, onBeforeUnmount } from 'vue';

const isRecording = ref(false);
const loading = ref(false);
const transcriptionText = ref('');
const currentPartial = ref('');
const saved = ref(false);
const errorMessage = ref('');
const micLevel = ref(0);
const audioDevices = ref([]);
const selectedDeviceId = ref('');
const activeDeviceLabel = ref('');

let socket = null;
let audioContext = null;
let mediaStream = null;
let workletNode = null;
let workletBlobUrl = null;
let source = null;
let sessionReady = false;
let lastFinalTurnOrder = -1;

const { fetchWithAuth } = useApi();
const userId = useCookie('userId');
const emit = defineEmits(['refresh']);

// Inline AudioWorklet processor: downsamples native mic rate -> 16kHz PCM16 in exact 100ms (1600-sample) chunks
const WORKLET_CODE = `
class Pcm16WorkletProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.chunkSize = 1600; // 100ms at 16kHz
    this.buffer = [];
    this.carry = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) return true;
    const channel = input[0];

    let sumSq = 0;
    for (let i = 0; i < channel.length; i++) {
      sumSq += channel[i] * channel[i];
    }
    const rms = Math.sqrt(sumSq / channel.length);

    const ratio = sampleRate / this.targetRate;
    let pos = this.carry;
    while (pos < channel.length) {
      const idx = Math.floor(pos);
      const s = Math.max(-1, Math.min(1, channel[idx]));
      this.buffer.push(s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff));
      pos += ratio;
    }
    this.carry = pos - channel.length;

    while (this.buffer.length >= this.chunkSize) {
      const chunk = new Int16Array(this.buffer.splice(0, this.chunkSize));
      this.port.postMessage({ pcm: chunk.buffer, rms }, [chunk.buffer]);
    }

    return true;
  }
}
registerProcessor('pcm16-worklet-processor', Pcm16WorkletProcessor);
`;

const loadAudioDevices = async () => {
  if (!navigator?.mediaDevices?.enumerateDevices) return;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    audioDevices.value = devices.filter((d) => d.kind === 'audioinput');
  } catch {
    // ignore permission errors before first getUserMedia
  }
};

const cleanupAudio = () => {
  if (workletNode) {
    workletNode.port.onmessage = null;
    workletNode.disconnect();
    workletNode = null;
  }
  if (workletBlobUrl) {
    URL.revokeObjectURL(workletBlobUrl);
    workletBlobUrl = null;
  }
  if (source) {
    source.disconnect();
    source = null;
  }
  if (mediaStream) {
    mediaStream.getTracks().forEach((track) => track.stop());
    mediaStream = null;
  }
  if (audioContext && audioContext.state !== 'closed') {
    audioContext.close();
    audioContext = null;
  }
  micLevel.value = 0;
  activeDeviceLabel.value = '';
};

const startRecording = async () => {
  loading.value = true;
  transcriptionText.value = '';
  currentPartial.value = '';
  saved.value = false;
  errorMessage.value = '';
  sessionReady = false;
  lastFinalTurnOrder = -1;

  try {
    const audioConstraints = {
      channelCount: 1,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: true,
    };
    if (selectedDeviceId.value) {
      audioConstraints.deviceId = { exact: selectedDeviceId.value };
    }

    mediaStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
    const track = mediaStream.getAudioTracks()[0];
    activeDeviceLabel.value = track?.label || '';
    await loadAudioDevices();

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    audioContext = new AudioCtx();
    if (audioContext.state === 'suspended') {
      await audioContext.resume();
    }

    // Register AudioWorklet module
    const blob = new Blob([WORKLET_CODE], { type: 'application/javascript' });
    workletBlobUrl = URL.createObjectURL(blob);
    await audioContext.audioWorklet.addModule(workletBlobUrl);

    const res = await fetchWithAuth('/auth/ai-token');
    const token = res?.token;
    if (!token) {
      throw new Error('Could not obtain temporary transcription token.');
    }

    // universal-streaming-multilingual gives instant live partial transcripts in Spanish & English
    const wsUrl = `wss://streaming.assemblyai.com/v3/ws?sample_rate=16000&speech_model=universal-streaming-multilingual&format_turns=true&token=${encodeURIComponent(token)}`;
    socket = new WebSocket(wsUrl);
    socket.binaryType = 'arraybuffer';

    socket.onopen = () => {
      isRecording.value = true;
      loading.value = false;

      source = audioContext.createMediaStreamSource(mediaStream);
      workletNode = new AudioWorkletNode(audioContext, 'pcm16-worklet-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
      });

      workletNode.port.onmessage = (event) => {
        const { pcm, rms } = event.data;
        micLevel.value = Math.round(rms * 400);
        if (!socket || socket.readyState !== WebSocket.OPEN || !sessionReady) return;
        socket.send(pcm);
      };

      // Output buffer stays silent (zeros), keeping the audio graph pulled without echo
      source.connect(workletNode);
      workletNode.connect(audioContext.destination);
    };

    socket.onmessage = (message) => {
      const data = JSON.parse(message.data);
      if (data.type === 'Begin') {
        sessionReady = true;
        return;
      }

      if (data.type === 'Turn' || typeof data.transcript === 'string') {
        const text = (data.transcript || '').trim();
        if (!text) return;

        if (data.end_of_turn === true) {
          if (data.turn_is_formatted === false && typeof data.turn_order === 'number') {
            currentPartial.value = text;
            return;
          }
          if (typeof data.turn_order === 'number' && data.turn_order === lastFinalTurnOrder) {
            return;
          }
          if (typeof data.turn_order === 'number') lastFinalTurnOrder = data.turn_order;
          transcriptionText.value += text + ' ';
          currentPartial.value = '';
        } else {
          currentPartial.value = text;
        }
      }
    };

    socket.onerror = (e) => {
      console.error('Socket error:', e);
      errorMessage.value = 'Connection error with real-time transcription service.';
      stopRecording();
    };

    socket.onclose = (e) => {
      if (e.code !== 1000 && e.code !== 1005 && e.reason) {
        errorMessage.value = `Streaming closed (${e.code}): ${e.reason}`;
      }
      if (isRecording.value) {
        cleanupAudio();
        if (currentPartial.value) {
          transcriptionText.value += currentPartial.value + ' ';
          currentPartial.value = '';
        }
        isRecording.value = false;
      }
      socket = null;
    };
  } catch (err) {
    console.error('Recording error', err);
    errorMessage.value = err?.message || 'Could not start microphone recording.';
    cleanupAudio();
    loading.value = false;
    isRecording.value = false;
  }
};

const stopRecording = () => {
  cleanupAudio();

  if (currentPartial.value) {
    transcriptionText.value += currentPartial.value + ' ';
    currentPartial.value = '';
  }

  if (socket) {
    const activeSocket = socket;
    socket = null;
    if (activeSocket.readyState === WebSocket.OPEN) {
      try {
        activeSocket.send(JSON.stringify({ type: 'Terminate' }));
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (activeSocket.readyState === WebSocket.OPEN) {
          activeSocket.close(1000, 'User stopped recording');
        }
      }, 300);
    }
  }

  isRecording.value = false;
};

const saveTranscription = async () => {
  const finalText = (transcriptionText.value || currentPartial.value).trim();
  if (!finalText) return;
  try {
    await fetchWithAuth('/transcriptions/live', {
      method: 'POST',
      body: {
        userId: userId.value,
        text: finalText,
      },
    });
    saved.value = true;
    emit('refresh');
  } catch (err) {
    console.error('Save live error', err);
    errorMessage.value = 'Could not save live transcription.';
  }
};

onMounted(() => {
  loadAudioDevices();
});

onBeforeUnmount(() => {
  stopRecording();
});
</script>
