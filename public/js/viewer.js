/* Catbox — full-screen image viewer: pinch/scroll zoom, pan, and double-tap
   zoom around the finger/cursor position. */
(function () {
  'use strict';

  var stage = document.getElementById('cb-viewer-stage');
  var image = document.getElementById('cb-viewer-image');
  var hint = document.getElementById('cb-viewer-hint');
  var zoomLabel = document.querySelector('[data-zoom-reset]');
  var zoomInButton = document.querySelector('[data-zoom-in]');
  var zoomOutButton = document.querySelector('[data-zoom-out]');

  if (!stage || !image) return;

  var MIN_SCALE = 1;
  var MAX_SCALE = 8;
  var BUTTON_STEP = 1.5;
  var DOUBLE_TAP_SCALE = 2.5;
  var DOUBLE_TAP_WINDOW_MS = 300;
  var DOUBLE_TAP_DISTANCE = 30;
  var TAP_MOVE_TOLERANCE = 10;

  var scale = 1;
  var tx = 0;
  var ty = 0;
  var pointers = new Map();
  var gesture = null;
  var lastTapTime = 0;
  var lastTapX = 0;
  var lastTapY = 0;
  var hintTimer = window.setTimeout(hideHint, 4000);

  function stageRect() {
    return stage.getBoundingClientRect();
  }

  function stageCenter() {
    var rect = stageRect();
    return {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
    };
  }

  /* Size the contain-fitted image would have at scale 1, matching the CSS
     `object-fit: contain` base layout. */
  function fittedSize() {
    var rect = stageRect();
    if (!image.naturalWidth || !image.naturalHeight || !rect.width || !rect.height) {
      return { width: 0, height: 0 };
    }
    var ratio = Math.min(rect.width / image.naturalWidth, rect.height / image.naturalHeight);
    return {
      width: image.naturalWidth * ratio,
      height: image.naturalHeight * ratio,
    };
  }

  function clampPan() {
    var rect = stageRect();
    var fitted = fittedSize();
    var maxX = Math.max(0, (fitted.width * scale - rect.width) / 2);
    var maxY = Math.max(0, (fitted.height * scale - rect.height) / 2);
    tx = Math.min(maxX, Math.max(-maxX, tx));
    ty = Math.min(maxY, Math.max(-maxY, ty));
  }

  function render() {
    clampPan();
    image.style.transform = 'translate(' + tx + 'px, ' + ty + 'px) scale(' + scale + ')';
    if (zoomLabel) zoomLabel.textContent = Math.round(scale * 100) + '%';
    stage.classList.toggle('is-zoomed', scale > 1.01);
  }

  function hideHint() {
    if (!hint || hint.classList.contains('is-hidden')) return;
    hint.classList.add('is-hidden');
    window.clearTimeout(hintTimer);
  }

  function reset() {
    scale = 1;
    tx = 0;
    ty = 0;
    render();
  }

  function zoomAt(clientX, clientY, nextScale) {
    var target = Math.min(MAX_SCALE, Math.max(MIN_SCALE, nextScale));
    if (Math.abs(target - scale) < 0.0001) return;

    var center = stageCenter();
    var dx = clientX - center.x;
    var dy = clientY - center.y;
    var ratio = target / scale;

    tx = dx - (dx - tx) * ratio;
    ty = dy - (dy - ty) * ratio;
    scale = target;
    render();
  }

  function zoomBy(factor) {
    var center = stageCenter();
    zoomAt(center.x, center.y, scale * factor);
  }

  function distance(a, b) {
    var dx = a.x - b.x;
    var dy = a.y - b.y;
    return Math.sqrt(dx * dx + dy * dy);
  }

  function midpoint(a, b) {
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  }

  function firstPointer() {
    return pointers.values().next().value;
  }

  function twoPointers() {
    var iterator = pointers.values();
    return [iterator.next().value, iterator.next().value];
  }

  function captureTap(event, moved) {
    if (event.pointerType === 'mouse' || moved) return;

    var now = Date.now();
    var isDoubleTap =
      now - lastTapTime <= DOUBLE_TAP_WINDOW_MS &&
      Math.abs(event.clientX - lastTapX) <= DOUBLE_TAP_DISTANCE &&
      Math.abs(event.clientY - lastTapY) <= DOUBLE_TAP_DISTANCE;

    if (isDoubleTap) {
      lastTapTime = 0;
      if (scale > 1.01) {
        reset();
      } else {
        zoomAt(event.clientX, event.clientY, DOUBLE_TAP_SCALE);
      }
      return;
    }

    lastTapTime = now;
    lastTapX = event.clientX;
    lastTapY = event.clientY;
  }

  function beginGesture() {
    if (pointers.size === 1) {
      var point = firstPointer();
      gesture = {
        type: 'pan',
        startX: point.x,
        startY: point.y,
        startTx: tx,
        startTy: ty,
        moved: false,
      };
      return;
    }

    if (pointers.size === 2) {
      var pair = twoPointers();
      var middle = midpoint(pair[0], pair[1]);
      gesture = {
        type: 'pinch',
        startDistance: distance(pair[0], pair[1]) || 1,
        startMidX: middle.x,
        startMidY: middle.y,
        startScale: scale,
        startTx: tx,
        startTy: ty,
        moved: true,
      };
      return;
    }

    gesture = null;
  }

  function updateGesture(event) {
    if (!gesture) return;

    if (gesture.type === 'pinch' && pointers.size === 2) {
      var pair = twoPointers();
      var middle = midpoint(pair[0], pair[1]);
      var currentDistance = distance(pair[0], pair[1]) || 1;
      var target = gesture.startScale * (currentDistance / gesture.startDistance);
      var nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, target));
      var ratio = nextScale / gesture.startScale;
      var center = stageCenter();

      tx = (middle.x - center.x) - ((gesture.startMidX - center.x) - gesture.startTx) * ratio;
      ty = (middle.y - center.y) - ((gesture.startMidY - center.y) - gesture.startTy) * ratio;
      scale = nextScale;
      render();
      return;
    }

    if (gesture.type === 'pan' && pointers.size === 1) {
      var point = firstPointer();
      var dx = point.x - gesture.startX;
      var dy = point.y - gesture.startY;
      if (Math.abs(dx) > TAP_MOVE_TOLERANCE || Math.abs(dy) > TAP_MOVE_TOLERANCE) {
        gesture.moved = true;
      }
      tx = gesture.startTx + dx;
      ty = gesture.startTy + dy;
      render();
    }
  }

  stage.addEventListener('pointerdown', function (event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (stage.setPointerCapture) {
      try {
        stage.setPointerCapture(event.pointerId);
      } catch (error) {
        /* Pointer capture is an enhancement; gestures still work without it. */
      }
    }
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    hideHint();
    beginGesture();
  });

  stage.addEventListener('pointermove', function (event) {
    if (!pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    updateGesture(event);
  });

  function endPointer(event) {
    if (!pointers.has(event.pointerId)) return;
    var wasSingle = pointers.size === 1;
    var moved = gesture && gesture.moved;
    pointers.delete(event.pointerId);

    if (wasSingle) {
      captureTap(event, moved);
    }

    if (pointers.size === 0) {
      gesture = null;
    } else {
      beginGesture();
    }
  }

  stage.addEventListener('pointerup', endPointer);
  stage.addEventListener('pointercancel', endPointer);

  stage.addEventListener(
    'wheel',
    function (event) {
      if (!event.deltaY) return;
      event.preventDefault();
      hideHint();
      var factor = Math.exp(-event.deltaY * 0.0015);
      zoomAt(event.clientX, event.clientY, scale * factor);
    },
    { passive: false },
  );

  stage.addEventListener('dblclick', function (event) {
    event.preventDefault();
    if (scale > 1.01) {
      reset();
    } else {
      zoomAt(event.clientX, event.clientY, DOUBLE_TAP_SCALE);
    }
  });

  stage.addEventListener('gesturestart', function (event) {
    event.preventDefault();
  });

  if (zoomInButton) {
    zoomInButton.addEventListener('click', function () {
      hideHint();
      zoomBy(BUTTON_STEP);
    });
  }

  if (zoomOutButton) {
    zoomOutButton.addEventListener('click', function () {
      hideHint();
      zoomBy(1 / BUTTON_STEP);
    });
  }

  if (zoomLabel) {
    zoomLabel.addEventListener('click', function () {
      reset();
    });
  }

  window.addEventListener('keydown', function (event) {
    if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      zoomBy(BUTTON_STEP);
    } else if (event.key === '-' || event.key === '_') {
      event.preventDefault();
      zoomBy(1 / BUTTON_STEP);
    } else if (event.key === '0') {
      event.preventDefault();
      reset();
    }
  });

  window.addEventListener('resize', render);

  image.addEventListener('load', render);
  image.addEventListener('error', function () {
    if (!hint) return;
    window.clearTimeout(hintTimer);
    hint.textContent = 'Could not load image';
    hint.classList.remove('is-hidden');
  });

  render();
})();
