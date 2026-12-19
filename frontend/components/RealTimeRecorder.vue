<template>
  <div class="bg-white p-6 rounded shadow border-l-4" :class="isRecording ? 'border-red-500' : 'border-brand-primary'">
    <h2 class="text-xl font-bold mb-4 text-text-main">Live Microphone Transcription</h2>
    <p class="text-sm text-gray-500 mb-4">Record your voice to generate text in real-time.</p>

    <div class="mb-4">
      <button v-if="!isRecording" @click="startRecording" :disabled="loading" class="w-full bg-brand-primary hover:bg-brand-secondary text-white font-bold py-2 px-4 rounded transition-colors disabled:opacity-50">
        {{ loading ? 'Connecting...' : 'Start Recording' }}
      </button>
      <button v-else @click="stopRecording" class="w-full bg-red-600 hover:bg-red-700 text-white font-bold py-2 px-4 rounded transition-colors drop-shadow-md animate-pulse">
        Stop Recording
      </button>
    </div>

    <div v-if="isRecording" class="mb-3 flex items-center space-x-2 text-xs text-gray-600">
      <span class="inline-block w-2 h-2 rounded-full bg-red-500 animate-ping"></span>
      <span>Listening...</span>
      <div class="flex-1 h-2 bg-gray-200 rounded overflow-hidden">
        <div class="h-full bg-brand-primary transition-all duration-75" :style="{ width: `${Math.min(100, micLevel)}%` }"></div>
      </div>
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
import { ref, onBeforeUnmount } from 'vue';

const isRecording = ref(false);
const loading = ref(false);
const transcriptionText = ref('');
const currentPartial = ref('');
const saved = ref(false);
const errorMessage = ref('');
const micLevel = ref(0);

let socket = null;
let audioContext = null;
let mediaStream = null;
let processor = null;
let source = null;
let gainNode = null;
let sessionReady = false;
let lastFinalTurnOrder = -1;

const { fetchWithAuth } = useApi();
const userId = useCookie('userId');
const emit = defineEmits(['refresh']);

const downsampleTo16k = (input, inputRate) => {
  if (inputRate === 16000) return input;
  const ratio = inputRate / 16000;
  const outputLength = Math.floor(input.length / ratio);
  const output = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(Math.floor((i + 1) * ratio), input.length);
    let sum = 0;
    for (let j = start; j < end; j++) sum += input[j];
    output[i] = sum / Math.max(1, end - start);
  }
  return output;
};

const cleanupAudio = () => {
  if (processor) {
    processor.onaudioprocess = null;
    processor.disconnect();
    processor = null;
  }
  if (source) {
    source.disconnect();
    source = null;
  }
  if (gainNode) {
    gainNode.disconnect();
    gainNode = null;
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
    // Request mic & create/resume AudioContext directly inside click gesture
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
      },
    });

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    audioContext = new AudioCtx();
    if (audioContext.state === 'suspended') {
      await audioContext.resume();
    }

    const res = await fetchWithAuth('/auth/ai-token');
    const token = res?.token;
    if (!token) {
      throw new Error('Could not obtain temporary transcription token.');
    }

    const wsUrl = `wss://streaming.assemblyai.com/v3/ws?sample_rate=16000&speech_model=u3-rt-pro&format_turns=true&token=${encodeURIComponent(token)}`;
    socket = new WebSocket(wsUrl);
    socket.binaryType = 'arraybuffer';

    socket.onopen = () => {
      isRecording.value = true;
      loading.value = false;

      source = audioContext.createMediaStreamSource(mediaStream);
      processor = audioContext.createScriptProcessor(4096, 1, 1);
      // Keep graph active without audible loopback echo
      gainNode = audioContext.createGain();
      gainNode.gain.value = 0;

      const inputSampleRate = audioContext.sampleRate;

      processor.onaudioprocess = (e) => {
        const inputData = e.inputBuffer.getChannelData(0);

        // Compute visual mic level
        let sumSq = 0;
        for (let i = 0; i < inputData.length; i++) sumSq += inputData[i] * inputData[i];
        micLevel.value = Math.round(Math.sqrt(sumSq / inputData.length) * 350);

        if (!socket || socket.readyState !== WebSocket.OPEN || !sessionReady) return;

        const samples16k = downsampleTo16k(inputData, inputSampleRate);
        const pcm16 = new Int16Array(samples16k.length);
        for (let i = 0; i < samples16k.length; i++) {
          const s = Math.max(-1, Math.min(1, samples16k[i]));
          pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        socket.send(pcm16.buffer);
      };

      source.connect(processor);
      processor.connect(gainNode);
      gainNode.connect(audioContext.destination);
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
          // When format_turns=true, AssemblyAI may emit unformatted then formatted for the same turn_order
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

onBeforeUnmount(() => {
  stopRecording();
});
</script>
