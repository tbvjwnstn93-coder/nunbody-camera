# 눈바디 카메라

## 2단계: 찍은 뒤 자동 정렬 (기본 화면)
- 찍기(아이폰 기본 카메라, 권한 요청 없음) 또는 사진 추가(예전 사진 포함)
- 자세 인식(MediaPipe Pose, 폰 안에서 실행)으로 양쪽 어깨, 골반 가운데를 찾아 모든 사진을 같은 틀(1080x1440, 어깨 27%, 골반 61% 높이)에 맞춤
- 점이 어긋나면 끌어서 수동 보정, 포즈/촬영 시각/체중/컨디션/스탬프 여부 수정
- 비교: 밀어서 비교, 나란히, 나란히 사진 저장
- 실시간 겹쳐보기 촬영은 홈 아래 링크로 남겨 둠

같은 자리, 같은 각도, 같은 조건으로 눈바디 사진을 찍는 아이폰 홈 화면 앱(PWA).

## 1단계 기능
- 촬영: 정면, 측면, 후면 / 지난 사진 겹쳐보기(투명도 조절) / 어깨선, 배꼽선, 세로 중심선 가이드 / 수평계(기준 사진과 앞뒤 기울기 비교) / 밝기 비교 / 타이머 3, 5, 10초 / 세트 촬영(정면 → 측면 → 후면)
- 스탬프: 시각, 날짜와 요일, 포즈, D-day, 체중(직접 입력), 컨디션 태그
- 저장: 기기 안(IndexedDB)에 원본과 스탬프본 저장, 공유 시트로 사진 앱 저장
- 사진 안(EXIF UserComment)에 촬영 정보를 JSON으로 기록 → 트레이닝 로그 가져오기에서 사용 예정
- 기록 화면: 날짜별 보기, 포즈 필터, 다시 저장, 겹쳐보기 기준 지정, 삭제

사진은 폰 안에만 저장되고 서버로 올라가지 않는다.

## 설치
GitHub Pages 주소를 아이폰 사파리에서 열고 공유 → 홈 화면에 추가.

## EXIF 메타데이터 형식
`UserComment` = `ASCII\0\0\0` + JSON
```json
{"app":"nunbody-camera","v":1,"kind":"stamped|original","id":"p_...","setId":"set_...",
 "takenAt":"ISO","pose":"front|side|back","tag":"fasted|post_workout|after_meal|null",
 "weight":72.4,"roll":0.3,"pitch":-4.1,"brightness":128,"guides":{"shoulder":0.3,"navel":0.6,"center":0.5}}
```

piexifjs (MIT) 사용: `vendor/piexif.js`
MediaPipe Pose (Apache 2.0) 사용: `vendor/mediapipe-pose/`
