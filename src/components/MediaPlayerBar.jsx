import React, { useState, useEffect, useRef } from 'react';
import { useStorage } from '../context/StorageContext';
import {
  Play,
  Pause,
  Volume2,
  VolumeX,
  X,
  Music
} from 'lucide-react';

export function MediaPlayerBar() {
  const { activeAudioTrack, setActiveAudioTrack, ensureFileBlob } = useStorage();
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(0.8);
  const [isMuted, setIsMuted] = useState(false);
  const [audioUrl, setAudioUrl] = useState(null);

  // Web Audio API Frequency Heights (10 Bands)
  const [freqBars, setFreqBars] = useState([12, 24, 38, 50, 42, 65, 30, 48, 20, 35]);

  const audioRef = useRef(null);
  const audioCtxRef = useRef(null);
  const analyserRef = useRef(null);
  const animFrameRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    let url = null;
    if (!activeAudioTrack) {
      setAudioUrl(null);
      setIsPlaying(false);
      return;
    }

    const loadAudio = async () => {
      let blob = activeAudioTrack.blob;
      if (!(blob instanceof Blob) && typeof ensureFileBlob === 'function') {
        blob = await ensureFileBlob(activeAudioTrack);
      }
      if (cancelled) return;
      if (blob instanceof Blob) {
        url = URL.createObjectURL(blob);
        setAudioUrl(url);
        setIsPlaying(true);
      }
    };

    loadAudio().catch(() => {});

    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [activeAudioTrack, ensureFileBlob]);

  // Connect Web Audio API Frequency Analyser Node
  useEffect(() => {
    if (!audioRef.current || !isPlaying) return;

    try {
      if (!audioCtxRef.current) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
          audioCtxRef.current = new AudioCtx();
          analyserRef.current = audioCtxRef.current.createAnalyser();
          analyserRef.current.fftSize = 32;

          const source = audioCtxRef.current.createMediaElementSource(audioRef.current);
          source.connect(analyserRef.current);
          analyserRef.current.connect(audioCtxRef.current.destination);
        }
      } else if (audioCtxRef.current.state === 'suspended') {
        audioCtxRef.current.resume().catch(() => {});
      }

      const updateSpectrum = () => {
        if (analyserRef.current) {
          const dataArray = new Uint8Array(analyserRef.current.frequencyBinCount);
          analyserRef.current.getByteFrequencyData(dataArray);

          const bars = Array.from(dataArray.slice(0, 10)).map(val => Math.max(10, Math.min(100, (val / 255) * 100)));
          setFreqBars(bars);
        } else {
          setFreqBars(prev => prev.map(() => Math.floor(Math.random() * 60 + 20)));
        }
        animFrameRef.current = requestAnimationFrame(updateSpectrum);
      };

      updateSpectrum();
    } catch {
      // Fallback
    }

    return () => {
      if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);
    };
  }, [isPlaying]);

  if (!activeAudioTrack) return null;

  const togglePlay = () => {
    if (!audioRef.current) return;
    if (isPlaying) {
      audioRef.current.pause();
      setIsPlaying(false);
    } else {
      audioRef.current.play();
      setIsPlaying(true);
    }
  };

  const handleTimeUpdate = () => {
    if (audioRef.current) {
      setCurrentTime(audioRef.current.currentTime);
      setDuration(audioRef.current.duration || 0);
    }
  };

  const handleSeek = (e) => {
    const time = parseFloat(e.target.value);
    setCurrentTime(time);
    if (audioRef.current) audioRef.current.currentTime = time;
  };

  const handleVolumeChange = (e) => {
    const val = parseFloat(e.target.value);
    setVolume(val);
    if (audioRef.current) audioRef.current.volume = val;
    setIsMuted(val === 0);
  };

  const formatTime = (secs) => {
    if (isNaN(secs)) return '0:00';
    const m = Math.floor(secs / 60);
    const s = Math.floor(secs % 60);
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  };

  return (
    <div
      className="media-player-bar"
      style={{
        position: 'fixed',
        left: '50%',
        transform: 'translateX(-50%)',
        width: '92%',
        maxWidth: '780px',
        background: 'var(--bg-modal)',
        backdropFilter: 'blur(20px)',
        border: '1px solid var(--border-subtle)',
        borderRadius: '9px',
        boxShadow: '0 16px 40px rgba(0, 0, 0, 0.5)',
        padding: '10px 16px',
        zIndex: 2200,
        display: 'flex',
        alignItems: 'center',
        gap: '14px'
      }}
    >
      <audio
        ref={audioRef}
        src={audioUrl}
        autoPlay
        onTimeUpdate={handleTimeUpdate}
        onEnded={() => setIsPlaying(false)}
      />

      {/* Album / Track Badge */}
      <div className="media-player-track" style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: '160px' }}>
        <div style={{
          width: '34px',
          height: '34px',
          borderRadius: '7px',
          background: 'var(--bg-input)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: 'var(--accent-primary)',
          flexShrink: 0
        }}>
          <Music size={16} />
        </div>
        <div style={{ overflow: 'hidden' }}>
          <div style={{ fontWeight: '600', fontSize: '0.82rem', color: 'var(--text-primary)', textOverflow: 'ellipsis', overflow: 'hidden', whiteSpace: 'nowrap' }}>
            {activeAudioTrack.name}
          </div>
          <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>
            Playing Audio
          </div>
        </div>
      </div>

      {/* Dynamic 10-Band Frequency Spectrum Visualizer */}
      <div className="media-player-visualizer" style={{ display: 'flex', alignItems: 'flex-end', gap: '2px', height: '22px', padding: '0 4px' }}>
        {freqBars.map((heightPct, idx) => (
          <div
            key={idx}
            style={{
              width: '3px',
              height: isPlaying ? `${heightPct}%` : '4px',
              background: 'var(--accent-primary)',
              borderRadius: '2px',
              transition: 'height 0.1s ease'
            }}
          />
        ))}
      </div>

      {/* Main Scrubber Controls */}
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '3px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px' }}>
          <button
            className="btn btn-ghost btn-icon"
            onClick={togglePlay}
            style={{
              background: 'var(--accent-primary)',
              color: '#ffffff',
              height: '28px',
              width: '28px',
              borderRadius: '50%'
            }}
          >
            {isPlaying ? <Pause size={14} /> : <Play size={14} style={{ marginLeft: '2px' }} />}
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.7rem', color: 'var(--text-muted)' }}>
          <span>{formatTime(currentTime)}</span>
          <input
            type="range"
            min="0"
            max={duration || 100}
            value={currentTime}
            onChange={handleSeek}
            style={{ flex: 1, minWidth: 0, accentColor: 'var(--accent-primary)', height: '4px' }}
          />
          <span>{formatTime(duration)}</span>
        </div>
      </div>

      {/* Volume & Close */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
        <div className="media-player-volume" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <button
            className="btn btn-ghost btn-icon"
            onClick={() => { setIsMuted(!isMuted); if (audioRef.current) audioRef.current.muted = !isMuted; }}
            style={{ height: '28px', width: '28px', padding: 0 }}
            title={isMuted ? "Unmute" : "Mute"}
          >
            {isMuted ? <VolumeX size={15} color="var(--accent-rose)" /> : <Volume2 size={15} color="var(--text-secondary)" />}
          </button>
          <input
            type="range"
            min="0"
            max="1"
            step="0.05"
            value={isMuted ? 0 : volume}
            onChange={handleVolumeChange}
            style={{ width: '60px', accentColor: 'var(--accent-primary)', height: '4px', cursor: 'pointer' }}
            title="Volume"
          />
        </div>
        <button
          className="btn btn-ghost btn-icon"
          onClick={() => setActiveAudioTrack(null)}
          style={{ height: '28px', width: '28px', padding: 0 }}
          title="Close player"
        >
          <X size={15} />
        </button>
      </div>
    </div>
  );
}

