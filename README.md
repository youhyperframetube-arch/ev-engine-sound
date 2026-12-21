# EV 엔진 사운드

테슬라 모델 3/Y의 가속 페달과 속도를 OBD 블루투스 어댑터(Vgate vLinker MC BT4.0)로 읽어
가상 엔진음을 실시간으로 합성하는 모바일 웹앱(PWA)입니다.

## 실행 방법

웹 블루투스는 **https 주소**에서만 동작합니다. 이 폴더를 그대로 정적 호스팅(GitHub Pages 등)에 올린 뒤
안드로이드 **Chrome**으로 접속하고, 메뉴 → "홈 화면에 추가"로 설치하면 오프라인에서도 열립니다.

1. 차량을 깨운 상태에서 `OBD 연결` → 목록에서 `vLinker MC-IOS`(BLE 이름) 선택
2. 페달을 밟으면 엔진음이 납니다. 소리는 폰 → 차량 블루투스 오디오로 재생하세요.
3. 차 없이 확인하려면 `데모 주행`

안드로이드 설정의 블루투스 메뉴에서 미리 페어링할 필요는 없습니다(BLE는 앱에서 직접 연결).

## 동작 원리

- 테슬라는 표준 OBD-II PID에 응답하지 않으므로 어댑터를 CAN 모니터 모드(`STM`)로 두고
  `0x118`(가속 페달 %, P/R/N/D)과 `0x257`(차속) 프레임만 필터링해 해석합니다. (`obd.js`)
- 가상 파워트레인이 속도·페달로부터 자동변속 기어와 엔진 rpm·부하를 계산합니다. (`powertrain.js`)
- 엔진음은 엔진마다 약 17개 rpm 지점에서 만든 루프를 현재 rpm에 맞춰 피치 조절·크로스페이드합니다.
  각 지점마다 가속(풀 스로틀)·정속(약한 스로틀)·감속(스로틀 닫힘) 루프가 따로 있어 부하에 따라 섞이고,
  시동·정지음은 별도 클립으로 재생합니다. (`sampler.js`, `samples/`)

## 출처

- 엔진 음원: [tesla-pi](https://github.com/elwinchia/tesla-pi) 프로젝트의 엔진 루프 (BSD-3-Clause).
  [engine-sim](https://github.com/ange-yaghi/engine-sim) (AngeTheGreat, MIT)으로 렌더링한 것으로,
  이 앱에서는 엔진음·배기음을 섞어 다시 인코딩했습니다.
- CAN 신호 정의: [joshwardell/model3dbc](https://github.com/joshwardell/model3dbc)
