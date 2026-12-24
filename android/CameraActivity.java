package io.github.spiderman99sumit.spid9ycam;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.pm.PackageManager;
import android.graphics.Rect;
import android.hardware.camera2.*;
import android.hardware.camera2.params.StreamConfigurationMap;
import android.media.*;
import android.os.*;
import android.util.Range;
import android.util.Size;
import android.view.*;
import android.widget.*;
import org.json.*;
import java.io.*;
import java.net.*;
import java.nio.ByteBuffer;
import java.util.*;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;

/**
 * Spid9y Cam v2 — Direct USB Zero-Latency Android Camera & Hardware AVC Encoder.
 *
 * Key v2 latency eliminations:
 *   1. Hardware low-latency AVC configuration (KEY_LOW_LATENCY=1, KEY_MAX_B_FRAMES=0,
 *      KEY_LATENCY=1, KEY_PRIORITY=0, Constrained Baseline profile, CBR mode).
 *   2. Dedicated URGENT_DISPLAY blocking encoder drain thread (zero 3ms polling jitter).
 *   3. Capacity-2 latest-frame transport queue with instant IDR recovery (vs v1 20-frame/667ms queue).
 *   4. SP9V 17-byte length-prefixed USB framing with exact monotonic capture timestamps
 *      (eliminates receiver NAL lookahead buffering).
 *   5. Selectable 30/60 fps (cuts minimum frame cadence from 33.3ms to 16.6ms) + fast ISP pipeline.
 *   6. TCP_NODELAY + IPTOS_LOWDELAY + 64KB SO_SNDBUF on the ADB USB loopback socket.
 */
public class CameraActivity extends Activity {
  private static final byte[] USB_MAGIC = new byte[] { 'S', 'P', '9', 'V' };
  private static final int FLAG_KEY_FRAME = 0x01;
  private static final int FLAG_CODEC_CONFIG = 0x02;
  private static final int FLAG_FPS_60 = 0x04;
  private static final int FLAG_LOW_LATENCY = 0x08;
  private static final int USB_HEADER_BYTES = 17;

  private CameraManager manager;
  private CameraCharacteristics caps;
  private CameraDevice camera;
  private CameraCaptureSession session;
  private CaptureRequest.Builder request;
  private MediaCodec encoder;
  private Surface encoderSurface, previewSurface;
  private HandlerThread cameraThread;
  private Handler handler;
  private Thread drainThread;
  private SurfaceView preview;
  private LinearLayout controls;
  private TextView status;
  private Button startButton;
  private Spinner cameraPicker;
  private final ArrayList<String> cameraIds = new ArrayList<>();
  private String cameraId;
  private volatile boolean running = false, alive = true;
  private volatile Socket client;
  private ServerSocket videoServer, controlServer;

  // Capacity-2 queue prevents hidden multi-frame bufferbloat (max ~1 frame in flight)
  private final ArrayBlockingQueue<byte[]> packets = new ArrayBlockingQueue<>(2);
  private volatile byte[] codecConfig;
  private volatile boolean needKeyFrame = true;
  private volatile long encodedFrames = 0, sentFrames = 0, droppedFrames = 0;

  // v2 configurable low-latency stream profile
  private volatile int targetFps = 60;
  private volatile int activeFps = 30;
  private volatile int bitrateBps = 12_000_000;
  private volatile boolean lowLatencyMode = true;
  private volatile boolean framedProtocol = true;
  private volatile boolean hardwareLowLatencyActive = false;

  private boolean aeLock = false, awbLock = false, focusLock = false, torch = false, stabilise = false;
  private float zoom = 1f;
  private int compensation = 0;
  private String lastError = "";
  private volatile int generation = 0;
  private volatile long exposureNs = 0;
  private volatile long lastCaptureMonoNs = 0;
  private volatile long captureEncodeUs = 0;
  private volatile int actualIso = 0, aeState = -1;
  private String codecAttempts = "";
  private final HashMap<String, Switch> controlSwitches = new HashMap<>();
  private boolean syncingControls = false;

  private final CameraCaptureSession.CaptureCallback captureStats = new CameraCaptureSession.CaptureCallback() {
    @Override
    public void onCaptureCompleted(CameraCaptureSession s, CaptureRequest r, TotalCaptureResult result) {
      lastCaptureMonoNs = System.nanoTime();
      Long exposure = result.get(CaptureResult.SENSOR_EXPOSURE_TIME);
      Integer iso = result.get(CaptureResult.SENSOR_SENSITIVITY);
      Integer state = result.get(CaptureResult.CONTROL_AE_STATE);
      if (exposure != null) exposureNs = exposure;
      if (iso != null) actualIso = iso;
      if (state != null) aeState = state;
    }
  };

  @Override
  public void onCreate(Bundle state) {
    super.onCreate(state);
    getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    manager = (CameraManager) getSystemService(Context.CAMERA_SERVICE);
    cameraThread = new HandlerThread("Spid9yCameraV2", android.os.Process.THREAD_PRIORITY_URGENT_DISPLAY);
    cameraThread.start();
    handler = new Handler(cameraThread.getLooper());

    LinearLayout root = new LinearLayout(this);
    root.setOrientation(LinearLayout.HORIZONTAL);
    root.setBackgroundColor(0xff0b0e11);
    preview = new SurfaceView(this);
    preview.getHolder().setFixedSize(1920, 1080);
    root.addView(preview, new LinearLayout.LayoutParams(0, -1, 1));

    ScrollView scroll = new ScrollView(this);
    controls = new LinearLayout(this);
    controls.setOrientation(LinearLayout.VERTICAL);
    controls.setPadding(dp(15), dp(10), dp(15), dp(10));
    scroll.addView(controls);
    root.addView(scroll, new LinearLayout.LayoutParams(dp(290), -1));
    setContentView(root);

    label("SPID9Y CAM v2", 18);
    status = label("Direct USB Zero-Latency Pipeline\nCamera is stopped", 12);
    cameraPicker = new Spinner(this);
    try {
      ArrayList<String> names = new ArrayList<>();
      ArrayList<String> availableIds = new ArrayList<>(Arrays.asList(manager.getCameraIdList()));
      Collections.sort(availableIds, (a, b) -> {
        try {
          Integer fa = manager.getCameraCharacteristics(a).get(CameraCharacteristics.LENS_FACING);
          Integer fb = manager.getCameraCharacteristics(b).get(CameraCharacteristics.LENS_FACING);
          return Integer.compare(
            fa != null && fa == CameraCharacteristics.LENS_FACING_FRONT ? 0 : 1,
            fb != null && fb == CameraCharacteristics.LENS_FACING_FRONT ? 0 : 1
          );
        } catch (Exception ignored) { return 0; }
      });
      for (String id : availableIds) {
        CameraCharacteristics c = manager.getCameraCharacteristics(id);
        StreamConfigurationMap map = c.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
        boolean fullhd = false;
        if (map != null && map.getOutputSizes(MediaCodec.class) != null) {
          for (Size size : map.getOutputSizes(MediaCodec.class)) {
            if (size.getWidth() == 1920 && size.getHeight() == 1080) { fullhd = true; break; }
          }
        }
        if (!fullhd) continue;
        Integer facing = c.get(CameraCharacteristics.LENS_FACING);
        names.add((facing != null && facing == CameraCharacteristics.LENS_FACING_FRONT ? "Front" : "Back") + " camera " + id);
        cameraIds.add(id);
      }
      cameraPicker.setAdapter(new ArrayAdapter<String>(this, android.R.layout.simple_spinner_dropdown_item, names));
      if (!cameraIds.isEmpty()) {
        cameraId = cameraIds.get(0);
        caps = manager.getCameraCharacteristics(cameraId);
      }
    } catch (Exception e) { showError(e); }

    controls.addView(cameraPicker);
    startButton = new Button(this);
    startButton.setText("START 1080p ZERO-LATENCY");
    controls.addView(startButton);
    startButton.setOnClickListener(v -> { if (running) stopCamera(); else begin(); });

    Button reset = new Button(this);
    reset.setText("RESET CAMERA CONTROLS");
    controls.addView(reset);
    reset.setOnClickListener(v -> {
      if (running) stopCamera();
      aeLock = awbLock = focusLock = torch = stabilise = false;
      lowLatencyMode = true;
      zoom = 1f;
      compensation = 0;
      renderCameraControls();
    });

    cameraPicker.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener() {
      public void onNothingSelected(AdapterView<?> p) {}
      public void onItemSelected(AdapterView<?> p, View v, int position, long id) {
        if (running) return;
        try {
          cameraId = cameraIds.get(position);
          caps = manager.getCameraCharacteristics(cameraId);
          aeLock = awbLock = focusLock = torch = stabilise = false;
          compensation = 0;
          zoom = 1f;
          renderCameraControls();
        } catch (Exception e) { showError(e); }
      }
    });

    renderCameraControls();
    Thread videoThread = new Thread(this::serveVideo, "Spid9yVideoSocket");
    videoThread.setPriority(Thread.MAX_PRIORITY);
    videoThread.start();
    new Thread(this::serveControl, "Spid9yControlSocket").start();
    handler.postDelayed(new Runnable() {
      public void run() {
        if (!alive) return;
        updateStatus();
        handler.postDelayed(this, 1000);
      }
    }, 1000);
  }

  private int dp(int n) { return (int) (n * getResources().getDisplayMetrics().density); }

  private TextView label(String text, int size) {
    TextView t = new TextView(this);
    t.setText(text);
    t.setTextSize(size);
    t.setTextColor(0xffe2e8f0);
    t.setPadding(0, dp(6), 0, dp(6));
    controls.addView(t);
    return t;
  }

  private void toggle(String name, boolean enabled, boolean checked, java.util.function.Consumer<Boolean> change) {
    Switch s = new Switch(this);
    s.setText(name + (enabled ? "" : " (unsupported)"));
    s.setTextColor(0xffcbd5e1);
    s.setChecked(checked);
    s.setEnabled(enabled);
    controls.addView(s);
    controlSwitches.put(name, s);
    s.setOnCheckedChangeListener((button, value) -> {
      if (!syncingControls) {
        change.accept(value);
        applyControls();
      }
    });
  }

  private boolean contains(int[] values, int n) {
    if (values != null) for (int x : values) if (x == n) return true;
    return false;
  }

  private boolean supports60Fps() {
    if (caps == null) return false;
    Range<Integer>[] ranges = caps.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES);
    if (ranges == null) return false;
    for (Range<Integer> r : ranges) {
      if (r.getUpper() >= 60) return true;
    }
    return false;
  }

  private void renderCameraControls() {
    controlSwitches.clear();
    while (controls.getChildCount() > 5) controls.removeViewAt(5);
    if (caps == null) {
      label("No camera exposes 1920 x 1080 video.", 13);
      return;
    }
    toggle("Zero-latency mode", true, lowLatencyMode, value -> {
      lowLatencyMode = value;
      if (running) restartCamera();
    });
    toggle("60 fps capture", supports60Fps(), targetFps >= 60 && supports60Fps(), value -> {
      targetFps = value ? 60 : 30;
      if (running) restartCamera();
    });
    toggle("Exposure lock", Boolean.TRUE.equals(caps.get(CameraCharacteristics.CONTROL_AE_LOCK_AVAILABLE)), aeLock, value -> aeLock = value);
    toggle("White balance lock", Boolean.TRUE.equals(caps.get(CameraCharacteristics.CONTROL_AWB_LOCK_AVAILABLE)), awbLock, value -> awbLock = value);
    toggle("Focus lock", contains(caps.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES), CaptureRequest.CONTROL_AF_MODE_AUTO), focusLock, this::setFocusLock);
    toggle("Torch", Boolean.TRUE.equals(caps.get(CameraCharacteristics.FLASH_INFO_AVAILABLE)), torch, value -> torch = value);
    boolean eis = contains(caps.get(CameraCharacteristics.CONTROL_AVAILABLE_VIDEO_STABILIZATION_MODES), CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_ON);
    boolean ois = contains(caps.get(CameraCharacteristics.LENS_INFO_AVAILABLE_OPTICAL_STABILIZATION), CaptureRequest.LENS_OPTICAL_STABILIZATION_MODE_ON);
    toggle("Stabilization (adds 1-2 frames)", eis || ois, stabilise, value -> stabilise = value);

    Range<Integer> range = caps.get(CameraCharacteristics.CONTROL_AE_COMPENSATION_RANGE);
    if (range != null && range.getUpper() > range.getLower()) {
      TextView ev = label("Exposure compensation: 0 EV", 12);
      SeekBar seek = new SeekBar(this);
      seek.setMax(range.getUpper() - range.getLower());
      seek.setProgress(-range.getLower());
      controls.addView(seek);
      seek.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
        public void onStartTrackingTouch(SeekBar b) {}
        public void onStopTrackingTouch(SeekBar b) {}
        public void onProgressChanged(SeekBar b, int p, boolean user) {
          if (!user) return;
          compensation = p + range.getLower();
          ev.setText(String.format(Locale.US, "Exposure compensation: %+.1f EV", compensation * caps.get(CameraCharacteristics.CONTROL_AE_COMPENSATION_STEP).floatValue()));
          applyControls();
        }
      });
    }

    Float maxZoom = caps.get(CameraCharacteristics.SCALER_AVAILABLE_MAX_DIGITAL_ZOOM);
    if (maxZoom != null && maxZoom > 1) {
      float maximum = Math.min(maxZoom, 8f);
      TextView z = label("Zoom: 1.0x (digital crop)", 12);
      SeekBar seek = new SeekBar(this);
      seek.setMax(100);
      controls.addView(seek);
      seek.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
        public void onStartTrackingTouch(SeekBar b) {}
        public void onStopTrackingTouch(SeekBar b) {}
        public void onProgressChanged(SeekBar b, int p, boolean user) {
          if (!user) return;
          zoom = 1 + (maximum - 1) * p / 100f;
          z.setText(String.format(Locale.US, "Zoom: %.1fx (digital crop)", zoom));
          applyControls();
        }
      });
    }

    label("Direct USB v2 protocol (SP9V framed, 0 B-frames, depth-2 queue).\nKeep Spid9y Cam visible in foreground over a direct USB cable.", 11);
  }

  private void restartCamera() {
    stopCamera();
    handler.postDelayed(() -> runOnUiThread(this::begin), 120);
  }

  private int continuousFocus() {
    int[] modes = caps.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES);
    return contains(modes, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO)
      ? CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO
      : contains(modes, CaptureRequest.CONTROL_AF_MODE_AUTO)
        ? CaptureRequest.CONTROL_AF_MODE_AUTO
        : CaptureRequest.CONTROL_AF_MODE_OFF;
  }

  private void setFocusLock(boolean value) {
    if (focusLock == value) return;
    focusLock = value;
    if (running && request != null) {
      handler.post(() -> {
        try {
          if (session == null || request == null) return;
          request.set(CaptureRequest.CONTROL_AF_MODE, value ? CaptureRequest.CONTROL_AF_MODE_AUTO : continuousFocus());
          request.set(CaptureRequest.CONTROL_AF_TRIGGER, value ? CaptureRequest.CONTROL_AF_TRIGGER_START : CaptureRequest.CONTROL_AF_TRIGGER_CANCEL);
          session.capture(request.build(), null, handler);
          request.set(CaptureRequest.CONTROL_AF_TRIGGER, CaptureRequest.CONTROL_AF_TRIGGER_IDLE);
        } catch (Exception e) { showError(e); }
      });
    }
  }

  private void syncSwitches() {
    syncingControls = true;
    String[] names = { "Zero-latency mode", "60 fps capture", "Exposure lock", "White balance lock", "Focus lock", "Torch", "Stabilization (adds 1-2 frames)" };
    boolean[] values = { lowLatencyMode, activeFps >= 60, aeLock, awbLock, focusLock, torch, stabilise };
    for (int i = 0; i < names.length; i++) {
      Switch sw = controlSwitches.get(names[i]);
      if (sw != null) sw.setChecked(values[i]);
    }
    syncingControls = false;
  }

  private void remoteCommand(JSONObject command) {
    if (command.length() == 0) return;
    java.util.concurrent.CountDownLatch done = new java.util.concurrent.CountDownLatch(1);
    runOnUiThread(() -> {
      try {
        boolean needRestart = false;
        if (command.has("cameraId")) {
          String chosen = command.getString("cameraId");
          int index = cameraIds.indexOf(chosen);
          if (index < 0) throw new Exception("Camera does not expose 1080p.");
          if (!chosen.equals(cameraId)) {
            needRestart = running;
            stopCamera();
            cameraId = chosen;
            caps = manager.getCameraCharacteristics(chosen);
            aeLock = awbLock = focusLock = torch = stabilise = false;
            zoom = 1f;
            compensation = 0;
            cameraPicker.setSelection(index);
            renderCameraControls();
          }
        }
        if (command.has("fps")) {
          int reqFps = command.getInt("fps") >= 60 ? 60 : 30;
          if (reqFps != targetFps) {
            targetFps = reqFps;
            if (running) needRestart = true;
          }
        }
        if (command.has("bitrate")) {
          int reqBitrate = Math.max(4_000_000, Math.min(24_000_000, command.getInt("bitrate")));
          if (reqBitrate != bitrateBps) {
            bitrateBps = reqBitrate;
            if (running && encoder != null) {
              Bundle b = new Bundle();
              b.putInt(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, bitrateBps);
              try { encoder.setParameters(b); } catch (Exception ignored) { needRestart = true; }
            }
          }
        }
        if (command.has("lowLatency")) {
          boolean reqLow = command.getBoolean("lowLatency");
          if (reqLow != lowLatencyMode) {
            lowLatencyMode = reqLow;
            if (running) needRestart = true;
          }
        }
        if (command.has("framedProtocol")) {
          framedProtocol = command.getBoolean("framedProtocol");
        }
        if (command.optBoolean("requestKeyFrame", false)) {
          handler.post(this::requestKeyFrame);
        }
        if (command.has("exposureLocked") && Boolean.TRUE.equals(caps.get(CameraCharacteristics.CONTROL_AE_LOCK_AVAILABLE))) aeLock = command.getBoolean("exposureLocked");
        if (command.has("whiteBalanceLocked") && Boolean.TRUE.equals(caps.get(CameraCharacteristics.CONTROL_AWB_LOCK_AVAILABLE))) awbLock = command.getBoolean("whiteBalanceLocked");
        if (command.has("focusLocked") && contains(caps.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES), CaptureRequest.CONTROL_AF_MODE_AUTO)) setFocusLock(command.getBoolean("focusLocked"));
        if (command.has("torch") && Boolean.TRUE.equals(caps.get(CameraCharacteristics.FLASH_INFO_AVAILABLE))) torch = command.getBoolean("torch");
        if (command.has("stabilization")) stabilise = command.getBoolean("stabilization");
        if (command.has("zoom")) {
          Float max = caps.get(CameraCharacteristics.SCALER_AVAILABLE_MAX_DIGITAL_ZOOM);
          zoom = (float) Math.max(1, Math.min(max == null ? 1 : max, command.getDouble("zoom")));
        }
        if (command.has("exposureCompensation")) {
          Range<Integer> range = caps.get(CameraCharacteristics.CONTROL_AE_COMPENSATION_RANGE);
          if (range != null) compensation = Math.max(range.getLower(), Math.min(range.getUpper(), command.getInt("exposureCompensation")));
        }

        syncSwitches();
        applyControls();
        if (command.optBoolean("stop", false) && running) stopCamera();
        else if (needRestart) restartCamera();
        else if (command.optBoolean("start", false) && !running) begin();
      } catch (Exception e) { showError(e); } finally { done.countDown(); }
    });
    try { done.await(1500, TimeUnit.MILLISECONDS); } catch (InterruptedException ignored) {}
  }

  private void applyControls() {
    handler.post(() -> {
      if (request == null || session == null || !running) return;
      try {
        setControls();
        session.setRepeatingRequest(request.build(), captureStats, handler);
      } catch (Exception e) { showError(e); }
    });
  }

  private void setControls() {
    request.set(CaptureRequest.CONTROL_MODE, CaptureRequest.CONTROL_MODE_AUTO);
    request.set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON);
    if (Boolean.TRUE.equals(caps.get(CameraCharacteristics.CONTROL_AE_LOCK_AVAILABLE))) request.set(CaptureRequest.CONTROL_AE_LOCK, aeLock);
    if (Boolean.TRUE.equals(caps.get(CameraCharacteristics.CONTROL_AWB_LOCK_AVAILABLE))) request.set(CaptureRequest.CONTROL_AWB_LOCK, awbLock);
    request.set(CaptureRequest.CONTROL_AWB_MODE, CaptureRequest.CONTROL_AWB_MODE_AUTO);
    request.set(CaptureRequest.CONTROL_AE_EXPOSURE_COMPENSATION, compensation);
    request.set(CaptureRequest.CONTROL_AF_MODE, focusLock ? CaptureRequest.CONTROL_AF_MODE_AUTO : continuousFocus());
    request.set(CaptureRequest.CONTROL_AF_TRIGGER, CaptureRequest.CONTROL_AF_TRIGGER_IDLE);
    if (Boolean.TRUE.equals(caps.get(CameraCharacteristics.FLASH_INFO_AVAILABLE))) {
      request.set(CaptureRequest.FLASH_MODE, torch ? CaptureRequest.FLASH_MODE_TORCH : CaptureRequest.FLASH_MODE_OFF);
    }

    // Choose tightest fixed FPS range matching activeFps (prefer [60,60] or [30,30] to eliminate exposure cadence jitter)
    Range<Integer>[] ranges = caps.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES);
    Range<Integer> chosen = null;
    if (ranges != null) {
      for (Range<Integer> r : ranges) {
        if (r.getUpper() == activeFps && (chosen == null || r.getLower() > chosen.getLower())) {
          chosen = r;
        }
      }
      if (chosen == null) {
        for (Range<Integer> r : ranges) {
          if (r.getUpper() == 30 && (chosen == null || r.getLower() > chosen.getLower())) chosen = r;
        }
      }
    }
    if (chosen != null) request.set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, chosen);

    // Fast ISP modes strip multi-frame denoising latency in zero-latency mode
    if (lowLatencyMode) {
      int[] nrModes = caps.get(CameraCharacteristics.NOISE_REDUCTION_AVAILABLE_NOISE_REDUCTION_MODES);
      if (contains(nrModes, CaptureRequest.NOISE_REDUCTION_MODE_FAST)) {
        request.set(CaptureRequest.NOISE_REDUCTION_MODE, CaptureRequest.NOISE_REDUCTION_MODE_FAST);
      }
      int[] edgeModes = caps.get(CameraCharacteristics.EDGE_AVAILABLE_EDGE_MODES);
      if (contains(edgeModes, CaptureRequest.EDGE_MODE_FAST)) {
        request.set(CaptureRequest.EDGE_MODE, CaptureRequest.EDGE_MODE_FAST);
      }
    }

    Rect active = caps.get(CameraCharacteristics.SENSOR_INFO_ACTIVE_ARRAY_SIZE);
    if (active != null) {
      int w = (int) (active.width() / zoom);
      int h = (int) (active.height() / zoom);
      request.set(CaptureRequest.SCALER_CROP_REGION, new Rect(active.centerX() - w / 2, active.centerY() - h / 2, active.centerX() + w / 2, active.centerY() + h / 2));
    }

    boolean eis = contains(caps.get(CameraCharacteristics.CONTROL_AVAILABLE_VIDEO_STABILIZATION_MODES), CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_ON);
    boolean ois = contains(caps.get(CameraCharacteristics.LENS_INFO_AVAILABLE_OPTICAL_STABILIZATION), CaptureRequest.LENS_OPTICAL_STABILIZATION_MODE_ON);
    // EIS typically buffers 1-2 frames; leave off by default unless user explicitly enables stabilization
    if (eis) request.set(CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE, stabilise ? CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_ON : CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_OFF);
    if (ois) request.set(CaptureRequest.LENS_OPTICAL_STABILIZATION_MODE, stabilise && !eis ? CaptureRequest.LENS_OPTICAL_STABILIZATION_MODE_ON : CaptureRequest.LENS_OPTICAL_STABILIZATION_MODE_OFF);
  }

  private MediaFormat buildEncoderFormat(int fps, boolean strictZeroLatency) {
    MediaFormat format = MediaFormat.createVideoFormat("video/avc", 1920, 1080);
    format.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
    format.setInteger(MediaFormat.KEY_BIT_RATE, bitrateBps);
    format.setInteger(MediaFormat.KEY_FRAME_RATE, fps);
    format.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1);
    format.setInteger(MediaFormat.KEY_PRIORITY, 0); // Real-time encoder priority

    if (lowLatencyMode) {
      format.setInteger(MediaFormat.KEY_LATENCY, 1);
      if (Build.VERSION.SDK_INT >= 29) {
        format.setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0);
        format.setInteger(MediaFormat.KEY_PREPEND_HEADER_TO_SYNC_FRAMES, 1);
      }
      if (Build.VERSION.SDK_INT >= 30) {
        format.setInteger(MediaFormat.KEY_LOW_LATENCY, 1);
      }
      if (strictZeroLatency) {
        format.setInteger(MediaFormat.KEY_BITRATE_MODE, MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_CBR);
        format.setInteger(MediaFormat.KEY_PROFILE, MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline);
        format.setInteger(MediaFormat.KEY_LEVEL, MediaCodecInfo.CodecProfileLevel.AVCLevel42);
      }
    }
    return format;
  }

  private void begin() {
    if (running) return;
    if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
      requestPermissions(new String[] { Manifest.permission.CAMERA }, 1);
      return;
    }
    if (!preview.getHolder().getSurface().isValid()) {
      lastError = "Preview surface is loading. Tap Start again.";
      updateStatus();
      return;
    }
    if (caps == null) return;

    cameraPicker.setEnabled(false);
    startButton.setText("STOP CAMERA");
    running = true;
    final int current = ++generation;
    encodedFrames = sentFrames = droppedFrames = 0;
    lastError = "";
    packets.clear();
    codecConfig = null;
    needKeyFrame = true;
    activeFps = (targetFps >= 60 && supports60Fps()) ? 60 : 30;
    hardwareLowLatencyActive = false;

    handler.post(() -> {
      try {
        codecAttempts = "";
        encoder = null;
        int[] fpsOrder = activeFps == 60 ? new int[] { 60, 30 } : new int[] { 30 };

        outer:
        for (int candidateFps : fpsOrder) {
          for (MediaCodecInfo candidate : new MediaCodecList(MediaCodecList.ALL_CODECS).getCodecInfos()) {
            if (!candidate.isEncoder() || (Build.VERSION.SDK_INT >= 29 && !candidate.isHardwareAccelerated())) continue;
            boolean supportsAvc = false;
            for (String type : candidate.getSupportedTypes()) {
              if (type.equalsIgnoreCase("video/avc")) { supportsAvc = true; break; }
            }
            if (!supportsAvc) continue;

            MediaCodecInfo.CodecCapabilities capability;
            try {
              capability = candidate.getCapabilitiesForType("video/avc");
              if (!capability.getVideoCapabilities().areSizeAndRateSupported(1920, 1080, candidateFps)) continue;
              boolean surface = false;
              for (int color : capability.colorFormats) {
                if (color == MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface) { surface = true; break; }
              }
              if (!surface) continue;
            } catch (Exception ignored) { continue; }

            // Try strict zero-latency (CBR + Baseline + KEY_LOW_LATENCY + 0 B-frames) first, then relaxed fallback
            for (boolean strict : new boolean[] { true, false }) {
              MediaCodec trial = null;
              try {
                MediaFormat format = buildEncoderFormat(candidateFps, strict);
                trial = MediaCodec.createByCodecName(candidate.getName());
                trial.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
                encoder = trial;
                activeFps = candidateFps;
                hardwareLowLatencyActive = lowLatencyMode;
                codecAttempts += candidate.getName() + "@" + candidateFps + (strict ? "z" : "") + ": ok; ";
                break outer;
              } catch (Exception e) {
                codecAttempts += candidate.getName() + "@" + candidateFps + ": " + e.getMessage() + "; ";
                if (trial != null) try { trial.release(); } catch (Exception ignored) {}
              }
            }
          }
        }

        if (encoder == null) throw new Exception("No hardware encoder accepted 1080p. " + codecAttempts);
        encoderSurface = encoder.createInputSurface();
        encoder.start();
        previewSurface = preview.getHolder().getSurface();

        manager.openCamera(cameraId, new CameraDevice.StateCallback() {
          @Override
          public void onOpened(CameraDevice c) {
            if (!running || generation != current) { c.close(); return; }
            camera = c;
            try {
              request = c.createCaptureRequest(CameraDevice.TEMPLATE_RECORD);
              request.addTarget(encoderSurface);
              request.addTarget(previewSurface);
              setControls();
              c.createCaptureSession(Arrays.asList(encoderSurface, previewSurface), new CameraCaptureSession.StateCallback() {
                @Override
                public void onConfigured(CameraCaptureSession s) {
                  if (!running || generation != current) { s.close(); return; }
                  session = s;
                  try {
                    s.setRepeatingRequest(request.build(), captureStats, handler);
                    if (focusLock) {
                      request.set(CaptureRequest.CONTROL_AF_TRIGGER, CaptureRequest.CONTROL_AF_TRIGGER_START);
                      s.capture(request.build(), null, handler);
                      request.set(CaptureRequest.CONTROL_AF_TRIGGER, CaptureRequest.CONTROL_AF_TRIGGER_IDLE);
                    }
                    startDrainThread(current);
                    runOnUiThread(() -> syncSwitches());
                  } catch (Exception e) { fail(e); }
                }
                @Override
                public void onConfigureFailed(CameraCaptureSession s) {
                  fail(new Exception("This camera rejected 1080p preview + encoding."));
                }
              }, handler);
            } catch (Exception e) { fail(e); }
          }
          @Override public void onDisconnected(CameraDevice c) { c.close(); fail(new Exception("Camera disconnected")); }
          @Override public void onError(CameraDevice c, int code) { c.close(); fail(new Exception("Camera error " + code + ". Close other camera apps.")); }
        }, handler);
      } catch (Exception e) { fail(e); }
    });
  }

  private byte[] wrapUsbPacket(byte[] payload, int flags, long ptsUs) {
    if (!framedProtocol) return payload;
    byte[] packet = new byte[USB_HEADER_BYTES + payload.length];
    System.arraycopy(USB_MAGIC, 0, packet, 0, 4);
    packet[4] = (byte) (flags & 0xff);
    for (int i = 0; i < 8; i++) {
      packet[5 + i] = (byte) ((ptsUs >>> (56 - i * 8)) & 0xff);
    }
    int len = payload.length;
    packet[13] = (byte) ((len >>> 24) & 0xff);
    packet[14] = (byte) ((len >>> 16) & 0xff);
    packet[15] = (byte) ((len >>> 8) & 0xff);
    packet[16] = (byte) (len & 0xff);
    System.arraycopy(payload, 0, packet, USB_HEADER_BYTES, len);
    return packet;
  }

  /**
   * Dedicated blocking encoder drain thread running at URGENT_DISPLAY priority.
   * Eliminates the v1 3ms polling timer and wakes within microseconds of hardware completion.
   */
  private void startDrainThread(final int current) {
    drainThread = new Thread(() -> {
      android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_URGENT_DISPLAY);
      MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
      while (alive && running && generation == current) {
        MediaCodec enc = encoder;
        if (enc == null) break;
        try {
          int index = enc.dequeueOutputBuffer(info, 10_000); // 10ms blocking wait — instant wake on frame ready
          if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
            MediaFormat f = enc.getOutputFormat();
            ByteArrayOutputStream config = new ByteArrayOutputStream();
            for (String name : new String[] { "csd-0", "csd-1" }) {
              ByteBuffer b = f.getByteBuffer(name);
              if (b != null) {
                byte[] data = new byte[b.remaining()];
                b.get(data);
                config.write(data);
              }
            }
            codecConfig = config.toByteArray();
            continue;
          }
          if (index < 0) continue;

          ByteBuffer b = enc.getOutputBuffer(index);
          if (b != null && info.size > 0) {
            b.position(info.offset);
            b.limit(info.offset + info.size);
            byte[] data = new byte[info.size];
            b.get(data);

            if ((info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) {
              codecConfig = data;
              if (client != null && framedProtocol) {
                int cfgFlags = FLAG_CODEC_CONFIG | (activeFps >= 60 ? FLAG_FPS_60 : 0) | (lowLatencyMode ? FLAG_LOW_LATENCY : 0);
                packets.offer(wrapUsbPacket(data, cfgFlags, 0));
              }
            } else {
              encodedFrames++;
              long nowNs = System.nanoTime();
              long capNs = lastCaptureMonoNs;
              if (capNs > 0 && nowNs >= capNs) {
                long deltaUs = (nowNs - capNs) / 1000L;
                if (deltaUs < 120_000L) {
                  captureEncodeUs = captureEncodeUs == 0 ? deltaUs : (captureEncodeUs * 4 + deltaUs) / 5;
                }
              }
              boolean key = (info.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0;
              if (client != null && (!needKeyFrame || key)) {
                if (key && codecConfig != null) {
                  byte[] joined = new byte[codecConfig.length + data.length];
                  System.arraycopy(codecConfig, 0, joined, 0, codecConfig.length);
                  System.arraycopy(data, 0, joined, codecConfig.length, data.length);
                  data = joined;
                }
                int pktFlags = (key ? FLAG_KEY_FRAME : 0) | (activeFps >= 60 ? FLAG_FPS_60 : 0) | (lowLatencyMode ? FLAG_LOW_LATENCY : 0);
                long ptsUs = info.presentationTimeUs > 0 ? info.presentationTimeUs : (System.nanoTime() / 1000L);
                byte[] wire = wrapUsbPacket(data, pktFlags, ptsUs);

                if (needKeyFrame && key) {
                  packets.clear();
                  needKeyFrame = false;
                }
                if (!packets.offer(wire)) {
                  // Zero-bloat policy: drop immediately and recover with fresh IDR keyframe
                  packets.clear();
                  needKeyFrame = true;
                  droppedFrames++;
                  requestKeyFrame();
                }
              }
            }
          }
          enc.releaseOutputBuffer(index, false);
        } catch (IllegalStateException ignored) {
          break;
        } catch (Exception e) {
          if (running && generation == current) fail(e);
          break;
        }
      }
    }, "Spid9yEncoderDrain");
    drainThread.start();
  }

  private void requestKeyFrame() {
    MediaCodec enc = encoder;
    if (enc != null) {
      try {
        Bundle b = new Bundle();
        b.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0);
        enc.setParameters(b);
      } catch (Exception ignored) {}
    }
  }

  private void serveVideo() {
    android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_URGENT_DISPLAY);
    try {
      videoServer = new ServerSocket();
      videoServer.setReuseAddress(true);
      videoServer.bind(new InetSocketAddress("127.0.0.1", 8876));
      while (alive) {
        Socket s = videoServer.accept();
        s.setTcpNoDelay(true);
        try { s.setTrafficClass(0x10); } catch (Exception ignored) {} // IPTOS_LOWDELAY
        s.setSendBufferSize(64 * 1024); // Small 64KB kernel send buffer prevents TCP bufferbloat
        client = s;
        packets.clear();
        needKeyFrame = true;
        handler.post(this::requestKeyFrame);
        try {
          OutputStream output = s.getOutputStream();
          while (alive && !s.isClosed()) {
            byte[] packet = packets.poll(500, TimeUnit.MILLISECONDS);
            if (packet != null) {
              output.write(packet);
              output.flush();
              sentFrames++;
            }
          }
        } catch (Exception ignored) {}
        finally {
          if (client == s) client = null;
          try { s.close(); } catch (Exception ignored) {}
        }
      }
    } catch (Exception e) {
      if (alive) showError(e);
    }
  }

  private JSONObject info() {
    JSONObject o = new JSONObject();
    try {
      o.put("running", running);
      o.put("connected", client != null);
      o.put("width", 1920);
      o.put("height", 1080);
      o.put("targetFps", activeFps);
      o.put("requestedFps", targetFps);
      o.put("supports60Fps", supports60Fps());
      o.put("bitrate", bitrateBps);
      o.put("lowLatency", lowLatencyMode);
      o.put("hardwareLowLatency", hardwareLowLatencyActive);
      o.put("protocol", framedProtocol ? "v2-framed" : "v1-annexb");
      o.put("encodedFrames", encodedFrames);
      o.put("sentFrames", sentFrames);
      o.put("droppedFrames", droppedFrames);
      o.put("captureEncodeMs", Math.round(captureEncodeUs / 10.0) / 100.0);
      o.put("error", lastError);
      o.put("cameraId", cameraId);
      o.put("exposureLocked", aeLock);
      o.put("focusLocked", focusLock);
      o.put("whiteBalanceLocked", awbLock);
      o.put("exposureNs", exposureNs);
      o.put("iso", actualIso);
      o.put("aeState", aeState);
      o.put("previewReady", preview.getHolder().getSurface().isValid());
      o.put("version", "2.0.0");
      o.put("codecAttempts", codecAttempts);
      if (caps != null) {
        o.put("aeLockAvailable", Boolean.TRUE.equals(caps.get(CameraCharacteristics.CONTROL_AE_LOCK_AVAILABLE)));
        o.put("awbLockAvailable", Boolean.TRUE.equals(caps.get(CameraCharacteristics.CONTROL_AWB_LOCK_AVAILABLE)));
        o.put("hardwareLevel", caps.get(CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL));
        o.put("sensorOrientation", caps.get(CameraCharacteristics.SENSOR_ORIENTATION));
        o.put("encoder", encoder != null ? encoder.getName() : "");
        o.put("focusLockAvailable", contains(caps.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES), CaptureRequest.CONTROL_AF_MODE_AUTO));
        o.put("torchAvailable", Boolean.TRUE.equals(caps.get(CameraCharacteristics.FLASH_INFO_AVAILABLE)));
        o.put("stabilizationAvailable",
          contains(caps.get(CameraCharacteristics.CONTROL_AVAILABLE_VIDEO_STABILIZATION_MODES), CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_ON) ||
          contains(caps.get(CameraCharacteristics.LENS_INFO_AVAILABLE_OPTICAL_STABILIZATION), CaptureRequest.LENS_OPTICAL_STABILIZATION_MODE_ON));
        o.put("zoom", zoom);
        o.put("maxZoom", caps.get(CameraCharacteristics.SCALER_AVAILABLE_MAX_DIGITAL_ZOOM));
        o.put("exposureCompensation", compensation);
        Range<Integer> ev = caps.get(CameraCharacteristics.CONTROL_AE_COMPENSATION_RANGE);
        o.put("evMin", ev == null ? 0 : ev.getLower());
        o.put("evMax", ev == null ? 0 : ev.getUpper());
        o.put("evStep", caps.get(CameraCharacteristics.CONTROL_AE_COMPENSATION_STEP).floatValue());
        o.put("torch", torch);
        o.put("stabilization", stabilise);
        JSONArray cameras = new JSONArray();
        for (String id : cameraIds) {
          CameraCharacteristics c = manager.getCameraCharacteristics(id);
          JSONObject entry = new JSONObject();
          entry.put("id", id);
          entry.put("name", (c.get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_FRONT ? "Front" : "Back") + " camera " + id);
          cameras.put(entry);
        }
        o.put("cameras", cameras);
      }
    } catch (Exception ignored) {}
    return o;
  }

  private void serveControl() {
    try {
      controlServer = new ServerSocket();
      controlServer.setReuseAddress(true);
      controlServer.bind(new InetSocketAddress("127.0.0.1", 8877));
      while (alive) {
        try (Socket s = controlServer.accept()) {
          s.setTcpNoDelay(true);
          s.setSoTimeout(2000);
          BufferedReader reader = new BufferedReader(new InputStreamReader(s.getInputStream()));
          String line = reader.readLine();
          if (line != null) try { remoteCommand(new JSONObject(line)); } catch (Exception ignored) {}
          s.getOutputStream().write((info().toString() + "\n").getBytes("UTF-8"));
        } catch (Exception ignored) {}
      }
    } catch (Exception e) {
      if (alive) showError(e);
    }
  }

  private void updateStatus() {
    runOnUiThread(() -> status.setText(
      (running ? ("1080p / " + activeFps + " fps / " + (bitrateBps / 1_000_000) + " Mbps\n") : "Camera is stopped\n") +
      (client != null ? "Direct USB linked" : "Waiting for PC USB") +
      " | Frames " + encodedFrames + " | Drops " + droppedFrames + "\n" +
      (lowLatencyMode ? "ZERO-LATENCY " : "STANDARD ") + (aeLock ? "| AE LOCKED" : "| Auto AE") +
      (lastError.isEmpty() ? "" : "\n" + lastError)
    ));
  }

  private void fail(Exception e) {
    showError(e);
    runOnUiThread(this::stopCamera);
  }

  private void showError(Exception e) {
    lastError = e.toString();
    android.util.Log.e("Spid9yCamV2", lastError, e);
    runOnUiThread(() -> { if (status != null) status.setText(lastError); });
  }

  private void stopCamera() {
    running = false;
    generation++;
    cameraPicker.setEnabled(true);
    startButton.setText("START 1080p ZERO-LATENCY");
    handler.post(() -> {
      try { if (session != null) { session.stopRepeating(); session.close(); } } catch (Exception ignored) {}
      session = null;
      request = null;
      try { if (camera != null) camera.close(); } catch (Exception ignored) {}
      camera = null;
      try { if (encoder != null) { encoder.stop(); encoder.release(); } } catch (Exception ignored) {}
      encoder = null;
      if (encoderSurface != null) encoderSurface.release();
      encoderSurface = null;
      previewSurface = null;
      packets.clear();
      codecConfig = null;
      needKeyFrame = true;
      try { if (client != null) client.close(); } catch (Exception ignored) {}
      client = null;
      updateStatus();
    });
  }

  @Override
  public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
    super.onRequestPermissionsResult(requestCode, permissions, results);
    if (requestCode == 1 && results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) begin();
    else status.setText("Camera permission is needed. Tap Start and allow Camera.");
  }

  @Override
  public void onResume() {
    super.onResume();
    handler.postDelayed(() -> runOnUiThread(() -> {
      if (alive && !running && !isFinishing() &&
          checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED &&
          preview.getHolder().getSurface().isValid()) {
        begin();
      }
    }), 350);
  }

  @Override public void onPause() { super.onPause(); if (running) stopCamera(); }

  @Override
  public void onDestroy() {
    alive = false;
    stopCamera();
    try { if (videoServer != null) videoServer.close(); } catch (Exception ignored) {}
    try { if (controlServer != null) controlServer.close(); } catch (Exception ignored) {}
    handler.post(() -> cameraThread.quitSafely());
    super.onDestroy();
  }
}
