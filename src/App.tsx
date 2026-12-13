import { useEffect, useRef, useState } from "react";
import type { ChangeEvent } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import * as WebIFC from "web-ifc";
import "./App.css";

type SelectedInfo = {
  expressID: number;
  type: string;
  properties: Record<string, unknown>;
  worldCoord?: { x: number; y: number; z: number };
};

export default function App() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Three.js & web-ifc の参照保持
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const modelGroupRef = useRef<THREE.Group | null>(null);
  const ifcApiRef = useRef<WebIFC.IfcAPI | null>(null);
  const modelIdRef = useRef<number | null>(null);
  const selectedMeshRef = useRef<THREE.Mesh | null>(null);
  const originalMaterialRef = useRef<THREE.Material | THREE.Material[] | null>(null);

  // 平面直角座標系の原点オフセット（ジッター防止用）
  const coordOffsetRef = useRef<THREE.Vector3>(new THREE.Vector3(0, 0, 0));

  const [fileName, setFileName] = useState("");
  const [status, setStatus] = useState("IFCファイルを開いてください。");
  const [loading, setLoading] = useState(false);
  const [selectedInfo, setSelectedInfo] = useState<SelectedInfo | null>(null);

  // Three.js シーン初期化
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0xe5e7eb);
    sceneRef.current = scene;

    const camera = new THREE.PerspectiveCamera(
      45,
      container.clientWidth / container.clientHeight,
      0.1,
      100000
    );
    camera.position.set(30, 30, 30);
    cameraRef.current = camera;

    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setSize(container.clientWidth, container.clientHeight);
    renderer.setPixelRatio(window.devicePixelRatio);
    container.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controlsRef.current = controls;

    // ライティング & グリッド
    scene.add(new THREE.AmbientLight(0xffffff, 0.7));
    const dirLight = new THREE.DirectionalLight(0xffffff, 0.8);
    dirLight.position.set(50, 100, 50);
    scene.add(dirLight);
    scene.add(new THREE.GridHelper(100, 50));

    // リサイズ対応
    const onResize = () => {
      if (!container || !cameraRef.current || !rendererRef.current) return;
      cameraRef.current.aspect = container.clientWidth / container.clientHeight;
      cameraRef.current.updateProjectionMatrix();
      rendererRef.current.setSize(container.clientWidth, container.clientHeight);
    };
    window.addEventListener("resize", onResize);

    // 描画ループ
    let animId: number;
    const animate = () => {
      animId = requestAnimationFrame(animate);
      controls.update();
      renderer.render(scene, camera);
    };
    animate();

    return () => {
      cancelAnimationFrame(animId);
      window.removeEventListener("resize", onResize);
      renderer.dispose();
      if (container.contains(renderer.domElement)) {
        container.removeChild(renderer.domElement);
      }
    };
  }, []);

  // web-ifc 初期化
  const getIfcApi = async () => {
    if (ifcApiRef.current) return ifcApiRef.current;
    const api = new WebIFC.IfcAPI();
    // public/wasm/ に配置したWASMを読み込む
    api.SetWasmPath("/wasm/");
    await api.Init();
    ifcApiRef.current = api;
    return api;
  };

  // IFC読み込み & 3Dメッシュ生成
  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file || !sceneRef.current || !cameraRef.current || !containerRef.current) return;

    setLoading(true);
    setStatus("IFCファイルを解析しています...");
    setSelectedInfo(null);

    try {
      const api = await getIfcApi();
      const buffer = await file.arrayBuffer();
      const data = new Uint8Array(buffer);

      // 既存モデルのクリア
      if (modelGroupRef.current) {
        sceneRef.current.remove(modelGroupRef.current);
      }
      if (modelIdRef.current !== null) {
        api.CloseModel(modelIdRef.current);
      }

      // COORDINATE_TO_ORIGIN: true にするとweb-ifc側で原点付近に自動移動してくれるが、
      // 元の平面直角座標を正確に復元するため false で読み込み自前でオフセット計算する
      // 倍精度(64bit)の段階で原点付近に自動移動させ、Float32の桁落ち（管の潰れ）を防ぐ
      const modelID = api.OpenModel(data, { COORDINATE_TO_ORIGIN: true});
      modelIdRef.current = modelID;

      // web-ifc が自動移動したオフセット行列を取得（mm単位）
      const coordMatrixArray = api.GetCoordinationMatrix(modelID);
      const coordMatrix = new THREE.Matrix4().fromArray(coordMatrixArray);
      const rawOffset = new THREE.Vector3().setFromMatrixPosition(coordMatrix);

      // IFC側が mm 単位の場合、m 単位（0.001倍）にスケーリングして表示する
      const unitscale = 0.001

      const group = new THREE.Group();
      const highlightMaterial = new THREE.MeshLambertMaterial({
        color: 0x2563eb,
        transparent: true,
        opacity: 0.9,
      });

      // 全3Dメッシュを走査してThree.jsのMeshに変換
      api.StreamAllMeshes(modelID, (mesh) => {
        const placedGeometries = mesh.geometries;
        for (let i = 0; i < placedGeometries.size(); i++) {
          const placed = placedGeometries.get(i);
          const geom = api.GetGeometry(modelID, placed.geometryExpressID);
          const verts = api.GetVertexArray(geom.GetVertexData(), geom.GetVertexDataSize());
          const indices = api.GetIndexArray(geom.GetIndexData(), geom.GetIndexDataSize());

          // 頂点データ（x, y, z, nx, ny, nz の6要素ずつ）を分離
          const positions = new Float32Array(verts.length / 2);
          const normals = new Float32Array(verts.length / 2);
          for (let j = 0; j < verts.length; j += 6) {
            const idx = j / 2;
            positions[idx] = verts[j];
            positions[idx + 1] = verts[j + 1];
            positions[idx + 2] = verts[j + 2];
            normals[idx] = verts[j + 3];
            normals[idx + 1] = verts[j + 4];
            normals[idx + 2] = verts[j + 5];
          }

          const bufferGeom = new THREE.BufferGeometry();
          bufferGeom.setAttribute("position", new THREE.BufferAttribute(positions, 3));
          bufferGeom.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
          bufferGeom.setIndex(new THREE.BufferAttribute(indices, 1));

          const matrix = new THREE.Matrix4().fromArray(placed.flatTransformation);
          bufferGeom.applyMatrix4(matrix);

          const color = placed.color;
          const material = new THREE.MeshLambertMaterial({
            color: new THREE.Color(color.x, color.y, color.z),
            opacity: color.w,
            transparent: color.w < 1,
            side: THREE.DoubleSide,
          });

          const threeMesh = new THREE.Mesh(bufferGeom, material);
          // クリック判定用にexpressIDを保存
          threeMesh.userData = { expressID: mesh.expressID, highlightMaterial };
          group.add(threeMesh);

          geom.delete();
        }
      });

      // mm → m にスケール変換
      group.scale.set(unitscale, unitscale, unitscale);
      group.updateMatrixWorld(true);

      // モデル全体の中心をシーン原点(0,0,0)に配置
      const box = new THREE.Box3().setFromObject(group);
      const center = box.getCenter(new THREE.Vector3());
      group.position.set(-center.x, -center.y, -center.z);

      // 平面直角座標系の巨大座標による描画ブレを防ぐため、モデルの中心を原点(0,0,0)へ移動
      // const box = new THREE.Box3().setFromObject(group);
      // const center = box.getCenter(new THREE.Vector3());
      // coordOffsetRef.current.copy(center);

      // 元の平面直角座標（m単位）の基準オフセットを保存
      // GetCoordinationMatrix は「世界座標 → 原点移動後座標」への変換行列なので符号を反転して加算
      const worldCenter = new THREE.Vector3(
        (-rawOffset.x * unitscale) + center.x,
        (-rawOffset.y * unitscale) + center.y,
        (-rawOffset.z * unitscale) + center.z,
      );
      coordOffsetRef.current.copy(worldCenter);

      // group.position.set(-center.x, -center.y, -center.z);
      sceneRef.current.add(group);
      modelGroupRef.current = group;

      // カメラをモデル全体が収まる位置へ調整
      const size = box.getSize(new THREE.Vector3());
      const maxDim = Math.max(size.x, size.y, size.z) || 20;
      controlsRef.current?.target.set(0, 0, 0);
      cameraRef.current.position.set(maxDim * 0.8, maxDim * 0.8, maxDim * 0.8);
      controlsRef.current?.update();

      setFileName(file.name);
      setStatus(
        `読み込み完了（基準平面直角座標 X:${center.x.toFixed(2)}m, Y:${center.y.toFixed(2)}m, Z:${center.z.toFixed(2)}m）`
      );
    } catch (err) {
      console.error(err);
      setStatus(err instanceof Error ? `エラー：${err.message}` : "IFCの読み込みに失敗しました。");
    } finally {
      setLoading(false);
      event.target.value = "";
    }
  };

  // 3Dモデルクリック時の属性情報取得（Raycaster）
  const handleCanvasClick = async (event: React.MouseEvent<HTMLDivElement>) => {
    const container = containerRef.current;
    const camera = cameraRef.current;
    const group = modelGroupRef.current;
    const api = ifcApiRef.current;
    const modelID = modelIdRef.current;

    if (!container || !camera || !group || !api || modelID === null) return;

    const rect = container.getBoundingClientRect();
    const mouse = new THREE.Vector2(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1
    );

    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(mouse, camera);
    const intersects = raycaster.intersectObjects(group.children, true);

    // 前の選択ハイライトを解除
    if (selectedMeshRef.current && originalMaterialRef.current) {
      selectedMeshRef.current.material = originalMaterialRef.current;
      selectedMeshRef.current = null;
    }

    if (intersects.length === 0) {
      setSelectedInfo(null);
      return;
    }

    const hit = intersects[0];
    const mesh = hit.object as THREE.Mesh;
    const expressID = mesh.userData.expressID as number;

    // 選択部材をハイライト
    selectedMeshRef.current = mesh;
    originalMaterialRef.current = mesh.material;
    mesh.material = mesh.userData.highlightMaterial;

    // クリック地点の元の平面直角座標を復元
    const offset = coordOffsetRef.current;
    const worldCoord = {
      x: hit.point.x + offset.x,
      y: hit.point.y + offset.y,
      z: hit.point.z + offset.z,
    };

    // 基本属性（IfcProduct）とプロパティセット（IfcPropertySet）を取得
    const line = api.GetLine(modelID, expressID);
    const props: Record<string, unknown> = {
      ExpressID: expressID,
      IFCクラス: line?.constructor?.name ?? "Unknown",
      GlobalId: line?.GlobalId?.value ?? "",
      Name: line?.Name?.value ?? "",
      ObjectType: line?.ObjectType?.value ?? "",
    };

    // 関連するPropertySetを展開
    const psets = await api.properties.getPropertySets(modelID, expressID, true);
    for (const pset of psets) {
      const psetName = pset.Name?.value || "PropertySet";

      if (Array.isArray(pset.HasProperties)) {
        for (const prop of pset.HasProperties) {
          const key = `${psetName} / ${prop.Name?.value ?? "項目"}`;
          props[key] = prop.NominalValue?.value ?? "";
        }
      }
    }

    setSelectedInfo({
      expressID,
      type: String(props["IFCクラス"]),
      properties: props,
      worldCoord,
    });
  };

  return (
    <div style={{ width: "100vw", height: "100vh", position: "relative", overflow: "hidden" }}>
      {/* 左上コントロールパネル */}
      <div
        style={{
          position: "absolute",
          top: 12,
          left: 12,
          zIndex: 10,
          background: "rgba(255,255,255,0.97)",
          padding: "10px 12px",
          borderRadius: 8,
          boxShadow: "0 2px 8px rgba(0,0,0,0.18)",
          fontFamily: "sans-serif",
          color: "#222",
          maxWidth: 380,
        }}
      >
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={loading}
          style={{
            padding: "7px 14px",
            background: loading ? "#9ca3af" : "#2563eb",
            color: "#fff",
            border: 0,
            borderRadius: 6,
            cursor: loading ? "wait" : "pointer",
            fontWeight: 600,
          }}
        >
          {loading ? "読み込み中..." : "IFCファイルを開く"}
        </button>

        <input
          ref={fileInputRef}
          type="file"
          accept=".ifc"
          onChange={handleFileChange}
          style={{ display: "none" }}
        />

        {fileName && (
          <div style={{ fontSize: 12, marginTop: 7 }}>
            表示中：<strong>{fileName}</strong>
          </div>
        )}
        <div style={{ fontSize: 12, marginTop: 5 }}>{status}</div>
      </div>

      {/* 右側：選択部材の属性情報パネル */}
      {selectedInfo && (
        <div
          style={{
            position: "absolute",
            top: 12,
            right: 12,
            zIndex: 10,
            width: 340,
            maxHeight: "calc(100vh - 24px)",
            overflow: "auto",
            background: "rgba(255,255,255,0.97)",
            padding: 12,
            borderRadius: 8,
            boxShadow: "0 2px 8px rgba(0,0,0,0.18)",
            fontFamily: "sans-serif",
            color: "#222",
            fontSize: 12,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 8 }}>
            <strong>部材属性情報</strong>
            <button
              type="button"
              onClick={() => setSelectedInfo(null)}
              style={{
                border: 0,
                background: "transparent",
                cursor: "pointer",
                fontWeight: "bold",
              }}
            >
              ✕
            </button>
          </div>

          {selectedInfo.worldCoord && (
            <div style={{ background: "#eff6ff", padding: 6, borderRadius: 4, marginBottom: 8 }}>
              <strong>クリック地点（平面直角座標）</strong>
              <div>
                X: {selectedInfo.worldCoord.x.toFixed(3)} m / Y:{" "}
                {selectedInfo.worldCoord.y.toFixed(3)} m / Z:{" "}
                {selectedInfo.worldCoord.z.toFixed(3)} m
              </div>
            </div>
          )}

          <table style={{ borderCollapse: "collapse", width: "100%" }}>
            <tbody>
              {Object.entries(selectedInfo.properties).map(([key, val]) => (
                <tr key={key} style={{ borderBottom: "1px solid #e5e7eb" }}>
                  <th
                    style={{
                      textAlign: "left",
                      verticalAlign: "top",
                      padding: "5px 6px",
                      background: "#f3f4f6",
                      width: "42%",
                    }}
                  >
                    {key}
                  </th>
                  <td style={{ padding: "5px 6px", overflowWrap: "anywhere" }}>
                    {String(val ?? "")}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* 3Dビューア描画領域 */}
      <div
        ref={containerRef}
        onClick={handleCanvasClick}
        style={{ width: "100%", height: "100%", cursor: "grab" }}
      />
    </div>
  );
}