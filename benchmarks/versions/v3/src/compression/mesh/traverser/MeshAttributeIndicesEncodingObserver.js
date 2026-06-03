// compression/mesh/traverser/MeshAttributeIndicesEncodingObserver.js
// Ported from compression/mesh/traverser/mesh_attribute_indices_encoding_observer.h

// Observer that records vertex visit order during mesh traversal.
// Used to generate encoding/decoding order for attribute values.
class MeshAttributeIndicesEncodingObserver {

  constructor(attConnectivity, mesh, sequencer, encodingData) {
    this._attConnectivity = attConnectivity;
    this._encodingData = encodingData;
    this._mesh = mesh;
    this._sequencer = sequencer;
  }

  onNewFaceVisited(/* face */) {}

  onNewVertexVisited(vertex, corner) {
    const ed = this._encodingData;
    const n = ed._numValues;
    // corner == faceIndex * 3 + localIndex, and faces_[corner] is that corner's
    // point id — so this is mesh.faceVertex((corner/3)|0, corner%3) without the
    // dispatch or the divide/modulo.
    this._sequencer.addPointId(this._mesh.faces_[corner]);
    // Index writes into preallocated Int32Arrays (were Array.push / getter+setter).
    ed._encodedAttributeValueIndexToCornerMap[n] = corner;
    ed._vertexToEncodedAttributeValueIndexMap[vertex] = n;
    ed._numValues = n + 1;
  }

}

export { MeshAttributeIndicesEncodingObserver };
